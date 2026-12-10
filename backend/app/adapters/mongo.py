"""MongoDB adapter.

Each sandbox is its own database, `sb_<sandbox>`. Queries are written in mongosh
syntax (`db.orders.find({...}).sort({...})`), parsed with json5 and sent to the
real server. Steps come from `explain('executionStats')`: the stage tree is walked
leaf-first and each stage becomes a step labelled like the mock engine
(`IXSCAN customer.city_1`, `COLLSCAN orders`, `FETCH documents`), with the stage's
own executionTimeMillisEstimate. Planning time is the planner's
optimizationTimeMillis; the client round trip is measured too.
"""
from __future__ import annotations

import datetime as _dt
import difflib
import json
import re
import time
from typing import Any, AsyncIterator, Literal

import json5
from bson import ObjectId, json_util
from bson.decimal128 import Decimal128
from motor.motor_asyncio import AsyncIOMotorClient
from pymongo import WriteConcern
from pymongo.errors import PyMongoError

from .. import config
from ..contract import Data, Diagnostic, Done, Error, ExecEvent, Preset, Release, Result, Step, Touch

# ---------------------------------------------------------------- seed (same as frontend/src/data/mock/mongo.ts)


def seed() -> dict[str, dict[str, Any]]:
    return {
        "orders": {
            "indexes": ["customer.city"],
            "docs": [
                {"_id": "o1", "customer": {"name": "Ana", "city": "Lisbon"}, "items": [{"sku": "mouse", "qty": 1}], "total": 25, "status": "shipped"},
                {"_id": "o2", "customer": {"name": "Ben", "city": "Austin"}, "items": [{"sku": "monitor", "qty": 1}], "total": 189, "status": "shipped"},
                {"_id": "o3", "customer": {"name": "Ben", "city": "Austin"}, "items": [{"sku": "keyboard", "qty": 1}], "total": 49, "status": "pending"},
                {"_id": "o4", "customer": {"name": "Ana", "city": "Lisbon"}, "items": [{"sku": "monitor", "qty": 1}, {"sku": "cable", "qty": 2}], "total": 207, "status": "shipped"},
                {"_id": "o5", "customer": {"name": "Dee", "city": "Austin"}, "items": [{"sku": "cable", "qty": 3}], "total": 27, "status": "pending"},
                {"_id": "o6", "customer": {"name": "Eli", "city": "Berlin"}, "items": [{"sku": "webcam", "qty": 1}], "total": 59, "status": "cancelled"},
            ],
        },
        "products": {
            "indexes": ["sku"],
            "docs": [
                {"_id": "p1", "sku": "keyboard", "name": "Keyboard", "price": 49, "stock": 1, "tags": ["input"]},
                {"_id": "p2", "sku": "mouse", "name": "Mouse", "price": 25, "stock": 8, "tags": ["input"]},
                {"_id": "p3", "sku": "monitor", "name": "Monitor", "price": 189, "stock": 3, "tags": ["display"]},
                {"_id": "p4", "sku": "cable", "name": "USB cable", "price": 9, "stock": 40, "tags": ["accessory"]},
            ],
        },
    }


MONGO_METHODS = {
    "find", "findOne", "countDocuments", "insertOne", "insertMany", "updateOne", "updateMany",
    "deleteOne", "deleteMany", "aggregate", "createIndex",
}
CURSOR_METHODS = {"sort", "limit", "skip"}

PRESETS = [
    Preset(name="Find by nested field", blurb="Index scan on customer.city", query='db.orders.find({ "customer.city": "Austin" })'),
    Preset(name="Collection scan", blurb="No index on status, so every document is read", query='db.orders.find({ status: "pending" })'),
    Preset(name="Range query", blurb="Comparison operators", query="db.orders.find({ total: { $gte: 50 } }).sort({ total: -1 })"),
    Preset(name="Update with $push and $inc", blurb="Document-level lock, in-place change", query='db.orders.updateOne(\n  { _id: "o2" },\n  { $push: { items: { sku: "cable", qty: 2 } }, $inc: { total: 18 } }\n)'),
    Preset(name="Insert a new shape", blurb="No fixed schema: new fields are fine", query='db.orders.insertOne({\n  customer: { name: "Chen" },\n  items: [{ sku: "mouse", qty: 2 }],\n  total: 50,\n  gift: true\n})'),
    Preset(name="Delete cancelled", blurb="deleteMany with a filter", query='db.orders.deleteMany({ status: "cancelled" })'),
]

JOURNAL = "Write journal, acknowledge (w:1, j:true)"
J_TRUE = WriteConcern(w=1, j=True)

# ---------------------------------------------------------------- parsing (port of the mock's parseCall)


class QueryError(Exception):
    pass


def _close_paren(s: str, open_: int) -> int:
    depth, q = 0, None
    for i in range(open_, len(s)):
        c = s[i]
        if q:
            if c == q and s[i - 1] != "\\":
                q = None
            continue
        if c in "\"'":
            q = c
            continue
        if c == "(":
            depth += 1
        if c == ")":
            depth -= 1
            if depth == 0:
                return i
    return -1


_OID = re.compile(r"""ObjectId\(\s*(["'])([0-9a-fA-F]{24})\1\s*\)""")
_DATE = re.compile(r"""(?:new\s+)?(?:ISODate|Date)\(\s*(["'])([^"']*)\1\s*\)""")


def _js(text: str) -> Any:
    """Parse JS-ish literals (unquoted keys, single quotes, trailing commas) into BSON-ready Python values."""
    text = _OID.sub(lambda m: '{"$oid": "%s"}' % m.group(2), text)
    text = _DATE.sub(lambda m: '{"$date": "%s"}' % m.group(2), text)
    val = json5.loads(text)
    # Turn extended JSON ($oid, $date, ...) into real BSON types.
    return json_util.loads(json.dumps(val))


def parse_call(q: str) -> tuple[str, str, list[Any], list[tuple[str, Any]]]:
    src = re.sub(r";\s*$", "", q.strip())
    m = re.match(r"^db\.(\w+)\.(\w+)\(", src)
    if not m:
        raise QueryError('Write a call like db.orders.find({ "customer.city": "Austin" })')
    end = _close_paren(src, m.end() - 1)
    if end < 0:
        raise QueryError("Missing closing parenthesis")
    try:
        args = _js("[" + src[m.end():end] + "]")
    except Exception as e:
        raise QueryError(f"Could not read the arguments: {e}") from e
    chain: list[tuple[str, Any]] = []
    rest = src[end + 1:]
    while rest.strip():
        cm = re.match(r"^\s*\.(\w+)\(", rest)
        if not cm:
            raise QueryError(f"Unexpected text after the call: {rest.strip()[:20]}")
        ce = _close_paren(rest, cm.end() - 1)
        if ce < 0:
            raise QueryError("Missing closing parenthesis")
        inner = rest[cm.end():ce]
        try:
            arg = _js(inner) if inner.strip() else None
        except Exception as e:
            raise QueryError(f"Could not read the arguments of .{cm.group(1)}(): {e}") from e
        chain.append((cm.group(1), arg))
        rest = rest[ce + 1:]
    return m.group(1), m.group(2), args, chain


def _pos_at(q: str, idx: int) -> tuple[int, int]:
    line = q.count("\n", 0, idx) + 1
    col = idx - (q.rfind("\n", 0, idx) + 1) + 1
    return line, col


# ---------------------------------------------------------------- JSON helpers


def clean(v: Any) -> Any:
    """Make a BSON value JSON-safe for the UI."""
    if isinstance(v, dict):
        return {k: clean(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [clean(x) for x in v]
    if isinstance(v, ObjectId):
        return str(v)
    if isinstance(v, _dt.datetime):
        return v.isoformat()
    if isinstance(v, Decimal128):
        return float(v.to_decimal())
    if isinstance(v, bytes):
        return v.hex()
    return v


def dumps(v: Any) -> str:
    return json.dumps(clean(v), separators=(",", ":"), ensure_ascii=False)


def _err(e: Exception) -> str:
    details = getattr(e, "details", None)
    msg = (details or {}).get("errmsg") if isinstance(details, dict) else None
    msg = msg or str(e)
    return msg.split(", full error:")[0]


def _plural(n: int, word: str) -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


# ---------------------------------------------------------------- explain → steps

_CHILD_KEYS = ("inputStage", "outerStage", "innerStage", "thenStage", "elseStage")
_SILENT = {"COUNT", "UPDATE", "DELETE", "BATCHED_DELETE", "SHARDING_FILTER", "EXPRESS_UPDATE", "EXPRESS_DELETE"}
_INDEX_STAGES = {"IXSCAN", "COUNT_SCAN", "DISTINCT_SCAN", "EXPRESS_IXSCAN", "EXPRESS_UPDATE", "EXPRESS_DELETE", "IDHACK"}


def _children(node: dict) -> list[dict]:
    out = [node[k] for k in _CHILD_KEYS if isinstance(node.get(k), dict)]
    out += [x for x in node.get("inputStages", []) if isinstance(x, dict)]
    return out


def _est(node: dict) -> float:
    return float(node.get("executionTimeMillisEstimate") or 0)


def _sbe_stats(tree: dict | None) -> dict[int, dict[str, float]]:
    """SBE (explainVersion 2) runtime stats grouped by the planNodeId of the query-solution tree."""
    out: dict[int, dict[str, float]] = {}

    def walk(n: dict) -> None:
        pid = n.get("planNodeId")
        if pid is not None:
            s = out.setdefault(pid, {"ms": 0.0, "n": n.get("nReturned", 0)})  # first seen = top-most node
            s["ms"] = max(s["ms"], _est(n))
        for c in _children(n):
            walk(c)

    if tree:
        walk(tree)
    return out


def _winning_summary(win: dict) -> str:
    tree = win.get("queryPlan", win)
    parts: list[str] = []

    def walk(n: dict) -> None:
        for c in _children(n):
            walk(c)
        st = n.get("stage", "?")
        if st in _INDEX_STAGES and isinstance(n.get("keyPattern"), dict):
            kp = ", ".join(f"{k}: {v}" for k, v in n["keyPattern"].items())
            parts.append(f"{st} {{ {kp} }}")
        elif st in _INDEX_STAGES:
            parts.append(f"{st} {n.get('indexName', '_id_')}")
        else:
            parts.append(st)

    walk(tree)
    return " → ".join(parts)


class StageStep:
    def __init__(self, stage: str, label: str, ms: float, detail: str | None, node: dict):
        self.stage, self.label, self.ms, self.detail, self.node = stage, label, ms, detail, node

    def event(self) -> Step:
        return Step(label=self.label, ms=round(self.ms, 3), detail=self.detail)


def stage_steps(planner: dict, stats: dict | None, coll: str) -> list[StageStep]:
    """Leaf-first list of steps for one plan. Works for classic and SBE explain output."""
    win = planner.get("winningPlan", {})
    totals = stats or {}
    if "queryPlan" in win:  # SBE: shape from the query-solution tree, numbers by planNodeId
        tree, sbe = win["queryPlan"], _sbe_stats(totals.get("executionStages"))
    else:
        tree, sbe = totals.get("executionStages") or win, None
    out: list[StageStep] = []

    def walk(n: dict) -> None:
        kids = _children(n)
        for c in kids:
            walk(c)
        st = str(n.get("stage", "?")).upper()
        if sbe is not None:
            s = sbe.get(n.get("planNodeId"), {})
            ms, n_ret = s.get("ms", 0.0), s.get("n")
            if any(c.get("planNodeId") == n.get("planNodeId") for c in kids):
                ms = 0.0
        else:
            ms = max(0.0, _est(n) - sum(_est(c) for c in kids))
            n_ret = n.get("nReturned")
        has_stats = stats is not None
        if st in _SILENT and st not in _INDEX_STAGES:
            return
        if st == "COLLSCAN":
            docs = n.get("docsExamined", totals.get("totalDocsExamined"))
            label, detail = f"COLLSCAN {coll}", (f"{_plural(docs, 'document')} examined" if has_stats and docs is not None else "Reads every document in the collection")
        elif st in _INDEX_STAGES:
            name = n.get("indexName") or "_id_"
            label = f"IXSCAN {name}"
            keys = n.get("keysExamined", totals.get("totalKeysExamined") if st != "IXSCAN" else None)
            bits = [f"{keys} keys examined"] if has_stats and keys is not None else []
            if st == "COUNT_SCAN":
                bits.append("counted from the index alone, no documents loaded")
            elif st.startswith("EXPRESS") or st == "IDHACK":
                bits.append("express path: a direct _id lookup that skips the planner")
            elif n.get("indexBounds"):
                bits.append("bounds " + json.dumps(n["indexBounds"], ensure_ascii=False))
            detail = "; ".join(bits) or None
        elif st == "FETCH":
            docs = n.get("docsExamined")
            label, detail = "FETCH documents", (f"{_plural(docs, 'document')} loaded" if has_stats and docs is not None else None)
        elif st == "SORT" or st == "SORT_KEY_GENERATOR":
            if st == "SORT_KEY_GENERATOR":
                return
            pat = n.get("sortPattern") or {}
            label = "SORT by " + ", ".join(pat.keys()) if pat else "SORT"
            lim = n.get("limitAmount")
            detail = "Sorted in memory" + (f", keeping the top {lim}" if lim else "")
        elif st == "LIMIT":
            label, detail = f"LIMIT {n.get('limitAmount')}", None
        elif st == "SKIP":
            label, detail = f"SKIP {n.get('skipAmount')}", None
        elif st.startswith("PROJECTION"):
            label, detail = "PROJECT stage", None
        elif st == "GROUP":
            label = "GROUP stage"
            detail = f"{_plural(int(n_ret), 'document')} flow to the next stage" if has_stats and n_ret is not None else None
        elif st == "EOF":
            label, detail = "EOF", "The collection is empty or does not exist"
        else:
            label, detail = st, None
        if has_stats and n_ret is not None and st not in ("GROUP",) and detail is None:
            detail = f"{_plural(int(n_ret), 'document')} returned"
        out.append(StageStep(st, label, ms, detail, n))

    walk(tree)
    return out


def plan_step(planner: dict, extra: str | None = None) -> Step:
    win = planner.get("winningPlan", {})
    rejected = len(planner.get("rejectedPlans") or [])
    detail = f"Winning plan: {_winning_summary(win)}"
    if rejected:
        detail += f" ({rejected} other plan{'s' if rejected > 1 else ''} tried and rejected)"
    if extra:
        detail += f". {extra}"
    return Step(label="Parse and plan", ms=float(planner.get("optimizationTimeMillis") or 0), detail=detail)


def _top_stage_ms(stats: dict | None, names: set[str]) -> float:
    n = (stats or {}).get("executionStages") or {}
    if str(n.get("stage", "")).upper() in names:
        return max(0.0, _est(n) - sum(_est(c) for c in _children(n)))
    return 0.0


# ---------------------------------------------------------------- adapter


class MongoAdapter:
    id = "mongo"
    lang = "mongo"
    label = "MongoDB"
    presets = PRESETS

    def __init__(self) -> None:
        self.client: AsyncIOMotorClient | None = None
        self._ready: set[str] = set()

    # -- lifecycle
    async def connect(self) -> None:
        if self.client is None:
            self.client = AsyncIOMotorClient(config.MONGO_URL, serverSelectionTimeoutMS=2000, tz_aware=False)

    async def close(self) -> None:
        if self.client is not None:
            self.client.close()
            self.client = None

    async def health(self) -> bool:
        await self.connect()
        try:
            await self.client.admin.command("ping")
            return True
        except Exception:
            return False

    def db(self, sandbox: str):
        return self.client[f"sb_{sandbox}"]

    async def _ensure(self, sandbox: str) -> None:
        """Seed a sandbox the first time this process sees it, unless it already has data."""
        await self.connect()
        if sandbox in self._ready:
            return
        if not await self._collections(sandbox):
            await self.reset(sandbox, "seeded")
        self._ready.add(sandbox)

    async def _collections(self, sandbox: str) -> list[str]:
        names = await self.db(sandbox).list_collection_names()
        return sorted(n for n in names if not n.startswith("system."))

    async def reset(self, sandbox: str, mode: Literal["seeded", "empty"] = "seeded") -> None:
        await self.connect()
        await self.client.drop_database(f"sb_{sandbox}")
        if mode == "seeded":
            db = self.db(sandbox)
            for name, c in seed().items():
                await db[name].insert_many(c["docs"])
                for field in c["indexes"]:
                    await db[name].create_index(field)
        self._ready.add(sandbox)

    async def snapshot(self, sandbox: str) -> dict[str, Any]:
        await self._ensure(sandbox)
        db = self.db(sandbox)
        cols = []
        for name in await self._collections(sandbox):
            docs = await db[name].find({}).limit(config.MAX_ROWS).to_list(None)
            info = await db[name].index_information()
            idx = [", ".join(k for k, _ in spec["key"]) for spec in info.values()]
            cols.append({"name": name, "docs": clean(docs), "indexes": idx})
        return {"kind": "docs", "collections": cols}

    async def validate(self, sandbox: str, query: str) -> list[Diagnostic]:
        if not query.strip():
            return []
        out: list[Diagnostic] = []
        m = re.search(r"db\.(\w+)\.(\w+)", query)
        if m:
            try:
                await self._ensure(sandbox)
                names = await self._collections(sandbox)
            except Exception:
                names = None
            coll, method = m.group(1), m.group(2)
            if names is not None and coll not in names:
                line, col = _pos_at(query, m.start(1))
                near = difflib.get_close_matches(coll, names, n=1)
                msg = f'Collection "{coll}" does not exist' + (f'. Did you mean "{near[0]}"?' if near else "")
                out.append(Diagnostic(message=msg, line=line, col=col, endCol=col + len(coll), severity="warning"))
            if method not in MONGO_METHODS:
                line, col = _pos_at(query, m.start(2))
                out.append(Diagnostic(message=f"Unknown method {method}()", line=line, col=col, endCol=col + len(method), severity="error"))
        try:
            _, _, _, chain = parse_call(query)
            for fn, _arg in chain:
                if fn not in CURSOR_METHODS:
                    i = query.find("." + fn + "(")
                    line, col = _pos_at(query, max(0, i + 1))
                    out.append(Diagnostic(message=f"Unsupported cursor method .{fn}(). Use sort, limit or skip", line=line, col=col, endCol=col + len(fn), severity="error"))
        except QueryError as e:
            if not out:
                first = query.split("\n")[0]
                out.append(Diagnostic(message=str(e), line=1, col=1, endCol=len(first) + 1, severity="error"))
        return out

    # -- execution
    def execute(self, sandbox: str, query: str, explain_only: bool = False) -> AsyncIterator[ExecEvent]:
        return self._execute(sandbox, query, explain_only)

    async def _execute(self, sandbox: str, query: str, explain_only: bool) -> AsyncIterator[ExecEvent]:
        ev: list[ExecEvent] = []
        try:
            await self._ensure(sandbox)
            coll, method, args, chain = parse_call(query)
            if method not in MONGO_METHODS:
                raise QueryError(f"{method}() is not supported in the sandbox. Try one of: {', '.join(sorted(MONGO_METHODS))}")
            names = await self._collections(sandbox)
            if coll not in names and not method.startswith("insert") and method != "createIndex":
                near = difflib.get_close_matches(coll, names, n=1)
                raise QueryError(f'Collection "{coll}" does not exist.' + (f' Did you mean "{near[0]}"?' if near else "") + " Insert a document to create it.")
            run = _Run(self, sandbox, coll, ev, explain_only, exists=coll in names)
            if method in ("find", "findOne", "countDocuments"):
                await run.read(method, args, chain)
            elif method == "aggregate":
                await run.aggregate(args)
            elif method in ("insertOne", "insertMany"):
                await run.insert(method, args)
            elif method in ("updateOne", "updateMany"):
                await run.update(method, args)
            elif method in ("deleteOne", "deleteMany"):
                await run.delete(method, args)
            elif method == "createIndex":
                await run.create_index(args)
        except QueryError as e:
            ev.append(Error(message=str(e)))
        except PyMongoError as e:
            ev.append(Error(message=_err(e)))
        except Exception as e:  # keep the UI informed instead of failing the request
            ev.append(Error(message=f"{type(e).__name__}: {e}"))
        for e in ev:
            yield e


class _Run:
    """One query's execution: builds the event list."""

    def __init__(self, a: MongoAdapter, sandbox: str, coll: str, ev: list, explain_only: bool, exists: bool):
        self.a, self.sandbox, self.coll, self.ev, self.explain_only, self.exists = a, sandbox, coll, ev, explain_only, exists
        self.db = a.db(sandbox)
        self.c = self.db[coll]

    # -- helpers
    async def explain(self, cmd: dict) -> dict:
        return await self.db.command({"explain": cmd, "verbosity": "queryPlanner" if self.explain_only else "executionStats"})

    async def all_ids(self, limit: int = 0) -> list:
        cur = self.c.find({}, {"_id": 1})
        if limit:
            cur = cur.limit(limit)
        return [clean(d["_id"]) for d in await cur.to_list(None)]

    async def ids_for(self, filt: dict, limit: int = 0) -> list:
        cur = self.c.find(filt, {"_id": 1}).limit(limit or config.MAX_ROWS)
        return [clean(d["_id"]) for d in await cur.to_list(None)]

    def push(self, e: ExecEvent) -> None:
        self.ev.append(e)

    async def snap(self) -> None:
        self.push(Data(data=await self.a.snapshot(self.sandbox)))

    async def emit_plan(self, planner: dict, stats: dict | None, read_ids: list | None, extra: str | None = None) -> dict[str, int]:
        """Planner step + stage steps, with scan/read touches after the stages that produce documents."""
        self.push(plan_step(planner, extra))
        steps = stage_steps(planner, stats, self.coll)
        producers = [i for i, s in enumerate(steps) if s.stage in ("COLLSCAN", "FETCH") or s.stage in _INDEX_STAGES]
        last_producer = producers[-1] if producers else -1
        if any(s.stage == "FETCH" for s in steps):
            last_producer = max(i for i, s in enumerate(steps) if s.stage == "FETCH")
        for i, s in enumerate(steps):
            self.push(s.event())
            if s.stage == "COLLSCAN" and not self.explain_only:
                n = s.node.get("docsExamined") or (stats or {}).get("totalDocsExamined") or 0
                ids = await self.all_ids(int(n)) if n else []
                if ids:
                    self.push(Touch(kind="scan", target=self.coll, ids=ids))
            if i == last_producer and read_ids:
                self.push(Touch(kind="read", target=self.coll, ids=read_ids))
        st = stats or {}
        return {"docs": int(st.get("totalDocsExamined") or 0), "keys": int(st.get("totalKeysExamined") or 0)}

    def round_trip(self, ms: float, what: str) -> None:
        self.push(Step(label="Round trip to the server", ms=round(ms, 3), detail=f"Measured by the client: {what}, including the server work above"))

    def plan_only(self) -> None:
        self.push(Result(columns=[], rows=[], message="Plan only. Nothing was run."))
        self.push(Done(rowsExamined=0, rowsOut=0, locks="none: nothing was run"))

    # -- reads
    async def read(self, method: str, args: list, chain: list) -> None:
        filt = args[0] if args and args[0] is not None else {}
        proj = args[1] if method != "countDocuments" and len(args) > 1 else None
        if not isinstance(filt, dict):
            raise QueryError(f"{method}() takes a filter document, like {{ status: \"pending\" }}")
        sort, limit, skip = None, 0, 0
        for fn, arg in chain:
            if fn not in CURSOR_METHODS:
                raise QueryError(f"Unsupported cursor method .{fn}(). Use sort, limit or skip")
            if method == "countDocuments":
                raise QueryError("countDocuments() returns a number, so .sort(), .limit() and .skip() don't apply")
            if fn == "sort":
                if not isinstance(arg, dict) or not arg:
                    raise QueryError("sort() needs a document like { total: -1 }")
                sort = arg
            elif fn == "limit":
                limit = int(arg or 0)
            elif fn == "skip":
                skip = int(arg or 0)
        if method == "findOne":
            limit = 1
        if method == "countDocuments":
            cmd: dict = {"count": self.coll, "query": filt, "maxTimeMS": config.STATEMENT_TIMEOUT_MS}
        else:
            cmd = {"find": self.coll, "filter": filt, "maxTimeMS": config.STATEMENT_TIMEOUT_MS}
            if proj:
                cmd["projection"] = proj
            if sort:
                cmd["sort"] = sort
            if limit:
                cmd["limit"] = limit
            if skip:
                cmd["skip"] = skip
        exp = await self.explain(cmd)
        planner, stats = exp.get("queryPlanner", {}), exp.get("executionStats")
        if self.explain_only:
            await self.emit_plan(planner, None, None)
            return self.plan_only()

        t0 = time.perf_counter()
        if method == "countDocuments":
            count = await self.c.count_documents(filt, maxTimeMS=config.STATEMENT_TIMEOUT_MS)
            rt = (time.perf_counter() - t0) * 1000
            read_ids = await self.ids_for(filt)
            ex = await self.emit_plan(planner, stats, read_ids)
            self.round_trip(rt, "send countDocuments and receive the count")
            self.push(Result(columns=["count"], rows=[[count]]))
            self.push(Done(rowsExamined=max(ex["docs"], ex["keys"]), rowsOut=1, locks="none: snapshot read"))
            return
        cur = self.c.find(filt, proj, max_time_ms=config.STATEMENT_TIMEOUT_MS)
        if sort:
            cur = cur.sort(list(sort.items()))
        if skip:
            cur = cur.skip(skip)
        cur = cur.limit(min(limit, config.MAX_ROWS) if limit else config.MAX_ROWS)
        docs = await cur.to_list(None)
        rt = (time.perf_counter() - t0) * 1000
        read_ids = [clean(d["_id"]) for d in docs if "_id" in d]
        if not read_ids and docs:  # projection hid _id; look the ids up so the view can still highlight
            read_ids = await self.ids_for(filt, len(docs))
        ex = await self.emit_plan(planner, stats, read_ids)
        self.round_trip(rt, f"send {method} and receive {_plural(len(docs), 'document')}")
        self.push(Result(columns=["document"], rows=[[dumps(d)] for d in docs], message=None if len(docs) < config.MAX_ROWS else f"Showing the first {config.MAX_ROWS} documents"))
        examined = max(ex["docs"], ex["keys"])
        note = ("Examined many more documents than returned. An index on the filter field would help."
                if examined > len(docs) * 2 else "The customer is embedded in each order, so no join was needed.")
        self.push(Done(rowsExamined=examined, rowsOut=len(docs), locks="none: snapshot read", note=note))

    # -- aggregate
    async def aggregate(self, args: list) -> None:
        pipe = args[0] if args else None
        if not isinstance(pipe, list):
            raise QueryError("aggregate() takes an array of stages, like [{ $match: {...} }, { $group: {...} }]")
        for st in pipe:
            if not isinstance(st, dict) or len(st) != 1:
                raise QueryError("Each pipeline stage is a document with one operator, like { $match: {...} }")
        cmd = {"aggregate": self.coll, "pipeline": pipe, "cursor": {}, "maxTimeMS": config.STATEMENT_TIMEOUT_MS}
        exp = await self.explain(cmd)
        writes = any(next(iter(s)) in ("$out", "$merge") for s in pipe)

        docs: list = []
        rt = 0.0
        if not self.explain_only:
            t0 = time.perf_counter()
            docs = await self.c.aggregate(pipe, maxTimeMS=config.STATEMENT_TIMEOUT_MS).to_list(config.MAX_ROWS)
            rt = (time.perf_counter() - t0) * 1000
        first = pipe[0] if pipe else {}
        read_ids = None
        if not self.explain_only:
            read_ids = await self.ids_for(first["$match"]) if "$match" in first else await self.all_ids(config.MAX_ROWS)

        if "stages" in exp:
            stages = exp["stages"]
            cursor = stages[0].get("$cursor", {}) if stages else {}
            planner, stats = cursor.get("queryPlanner", {}), cursor.get("executionStats")
            ex = await self.emit_plan(planner, None if self.explain_only else stats, read_ids, extra=f"Pipeline with {_plural(len(pipe), 'stage')}")
            prev = float(stages[0].get("executionTimeMillisEstimate") or 0) if stages else 0.0
            for s in stages[1:]:
                op = next(k for k in s if k.startswith("$"))
                est = float(s.get("executionTimeMillisEstimate") or 0)
                n = s.get("nReturned")
                detail = None if self.explain_only or n is None else f"{_plural(int(n), 'document')} flow to the next stage"
                self.push(Step(label=f"{op[1:].upper()} stage", ms=max(0.0, est - prev), detail=detail))
                prev = max(prev, est)
        else:  # the whole pipeline was pushed down into the query layer
            planner, stats = exp.get("queryPlanner", {}), exp.get("executionStats")
            ex = await self.emit_plan(planner, None if self.explain_only else stats, read_ids, extra=f"Pipeline with {_plural(len(pipe), 'stage')}, all pushed down into the query engine")
        if self.explain_only:
            return self.plan_only()
        self.round_trip(rt, f"send aggregate and receive {_plural(len(docs), 'document')}")
        if writes:
            await self.snap()
        self.push(Result(columns=["document"], rows=[[dumps(d)] for d in docs]))
        self.push(Done(rowsExamined=max(ex["docs"], ex["keys"]), rowsOut=len(docs), locks="none: snapshot read",
                       note="Documents flow through the stages like an assembly line; each stage reshapes them for the next."))

    # -- writes
    async def insert(self, method: str, args: list) -> None:
        docs = [args[0]] if method == "insertOne" and args else (args[0] if args else None)
        if not isinstance(docs, list) or not docs or any(not isinstance(d, dict) for d in docs):
            raise QueryError("insert needs a document object" if method == "insertOne" else "insertMany() takes an array of documents")
        if self.explain_only:
            self.push(Step(label="Validate documents", ms=0, detail="MongoDB can't explain an insert: it always writes the documents and updates every index"))
            return self.plan_only()
        if not self.exists:
            self.push(Step(label=f"Create collection {self.coll} implicitly", ms=0, detail="Done by the server as part of the insert below"))
        # Fill in short, readable _ids on the client side, as drivers do with ObjectIds.
        prefix = (self.coll[:1] or "d").lower()
        taken = set(await self.all_ids()) if self.exists else set()
        nums = [int(m.group(1)) for i in taken if isinstance(i, str) and (m := re.fullmatch(re.escape(prefix) + r"(\d+)", i))]
        nxt = max(nums, default=0) + 1
        filled = []
        for d in docs:
            if "_id" not in d:
                d = {"_id": f"{prefix}{nxt}", **d}
                nxt += 1
            filled.append(d)
        opts = await self.db.command({"listCollections": 1, "filter": {"name": self.coll}})
        batch = opts.get("cursor", {}).get("firstBatch", [])
        has_validator = bool(batch and batch[0].get("options", {}).get("validator"))
        self.push(Step(label="Validate documents", ms=0, detail="This collection has a validator, so the server checks each document" if has_validator else "No schema validator on this collection, so any shape is accepted"))
        t0 = time.perf_counter()
        res = await self.c.with_options(write_concern=J_TRUE).insert_many(filled, ordered=True)
        rt = (time.perf_counter() - t0) * 1000
        ids = [clean(i) for i in res.inserted_ids]
        info = await self.c.index_information()
        idx = ", ".join(", ".join(k for k, _ in s["key"]) for s in info.values())
        self.push(Step(label=f"Write {_plural(len(ids), 'document')}", ms=round(rt, 3),
                       detail=f"Round trip for the insert, including the index updates ({idx}) and the journal write. Missing _ids were filled in by the client"))
        await self.snap()
        self.push(Touch(kind="write", target=self.coll, ids=ids))
        self.push(Step(label=f"Update indexes: {idx}", ms=0, detail="Part of the insert above"))
        self.push(Step(label=JOURNAL, ms=0, detail="Part of the insert above: the server replied only after the journal was on disk"))
        self.push(Result(columns=["acknowledged", "insertedIds"], rows=[[res.acknowledged, ", ".join(map(str, ids))]]))
        self.push(Done(rowsExamined=0, rowsOut=len(ids), locks="intent lock on the collection, document lock on the new documents"))

    async def update(self, method: str, args: list) -> None:
        if len(args) < 2:
            raise QueryError(f"{method}() takes a filter and an update, like {method}({{ _id: \"o2\" }}, {{ $set: {{ status: \"shipped\" }} }})")
        filt, upd = args[0] or {}, args[1]
        opts = args[2] if len(args) > 2 and isinstance(args[2], dict) else {}
        if isinstance(upd, dict):
            if not upd or not all(k.startswith("$") for k in upd):
                raise QueryError("Update document requires atomic operators like $set or $inc")
            ops = ", ".join(upd.keys())
        elif isinstance(upd, list):
            ops = "pipeline update"
        else:
            raise QueryError("The update must be a document like { $set: {...} } or a pipeline array")
        many = method == "updateMany"
        u = {"q": filt, "u": upd, "multi": many, "upsert": bool(opts.get("upsert"))}
        exp = await self.explain({"update": self.coll, "updates": [u]})
        planner, stats = exp.get("queryPlanner", {}), exp.get("executionStats")
        if self.explain_only:
            await self.emit_plan(planner, None, None)
            return self.plan_only()
        ids = await self.ids_for(filt, 0 if many else 1)
        ex = await self.emit_plan(planner, stats, ids)
        if ids:
            self.push(Touch(kind="lock", target=self.coll, ids=ids, by="you"))
        t0 = time.perf_counter()
        c = self.c.with_options(write_concern=J_TRUE)
        res = await (c.update_many if many else c.update_one)(filt, upd, upsert=bool(opts.get("upsert")))
        rt = (time.perf_counter() - t0) * 1000
        written = ids + ([clean(res.upserted_id)] if res.upserted_id is not None else [])
        if written:
            apply_ms = _top_stage_ms(stats, {"UPDATE"})
            self.push(Step(label=f"Apply {ops}", ms=round(apply_ms, 3), detail=f"{_plural(res.modified_count, 'document')} changed in place" + (", 1 inserted (upsert)" if res.upserted_id is not None else "")))
            await self.snap()
            if ids:
                self.push(Touch(kind="update", target=self.coll, ids=ids))
            if res.upserted_id is not None:
                self.push(Touch(kind="write", target=self.coll, ids=[clean(res.upserted_id)]))
            self.push(Step(label=JOURNAL, ms=round(rt, 3), detail="Round trip for the update: the server replied only after the journal was on disk"))
            if ids:
                self.push(Release(target=self.coll, ids=ids))
        else:
            self.round_trip(rt, "send the update (nothing matched)")
        cols, row = ["matchedCount", "modifiedCount"], [res.matched_count, res.modified_count]
        if res.upserted_id is not None:
            cols.append("upsertedId")
            row.append(clean(res.upserted_id))
        self.push(Result(columns=cols, rows=[row]))
        self.push(Done(rowsExamined=max(ex["docs"], ex["keys"]), rowsOut=res.modified_count + (1 if res.upserted_id is not None else 0),
                       locks="document-level lock until the write is journaled" if written else "none",
                       note="A single-document update is atomic, even when it changes nested arrays."))

    async def delete(self, method: str, args: list) -> None:
        filt = args[0] if args else None
        if not isinstance(filt, dict):
            raise QueryError(f"{method}() takes a filter document. Use {{}} to match every document")
        many = method == "deleteMany"
        exp = await self.explain({"delete": self.coll, "deletes": [{"q": filt, "limit": 0 if many else 1}]})
        planner, stats = exp.get("queryPlanner", {}), exp.get("executionStats")
        if self.explain_only:
            await self.emit_plan(planner, None, None)
            return self.plan_only()
        ids = await self.ids_for(filt, 0 if many else 1)
        ex = await self.emit_plan(planner, stats, ids)
        t0 = time.perf_counter()
        c = self.c.with_options(write_concern=J_TRUE)
        res = await (c.delete_many if many else c.delete_one)(filt)
        rt = (time.perf_counter() - t0) * 1000
        n = res.deleted_count
        if n:
            self.push(Touch(kind="delete", target=self.coll, ids=ids))
            self.push(Step(label=f"Delete {_plural(n, 'document')}", ms=round(_top_stage_ms(stats, {"DELETE", "BATCHED_DELETE"}), 3),
                           detail="Removed from the collection and from every index"))
            self.push(Step(label=JOURNAL, ms=round(rt, 3), detail="Round trip for the delete: the server replied only after the journal was on disk"))
            await self.snap()
        else:
            self.round_trip(rt, "send the delete (nothing matched)")
        self.push(Result(columns=["deletedCount"], rows=[[n]]))
        self.push(Done(rowsExamined=max(ex["docs"], ex["keys"]), rowsOut=n, locks="document-level locks" if n else "none"))

    async def create_index(self, args: list) -> None:
        keys = args[0] if args else None
        if not isinstance(keys, dict) or not keys:
            raise QueryError("createIndex needs a key like { status: 1 }")
        opts = args[1] if len(args) > 1 and isinstance(args[1], dict) else {}
        name = opts.get("name") or "_".join(f"{k}_{v}" for k, v in keys.items())
        if self.explain_only:
            self.push(Step(label=f"Scan {self.coll} and build index {name}", ms=0, detail="Not run: building an index can't be explained"))
            return self.plan_only()
        before = await self.c.index_information() if self.exists else {}
        ids = await self.all_ids(config.MAX_ROWS)
        t0 = time.perf_counter()
        created = await self.c.create_index(list(keys.items()), **opts)
        rt = (time.perf_counter() - t0) * 1000
        existed = created in before
        detail = "The index already existed, so nothing was built" if existed else f"Round trip for createIndexes: read {_plural(len(ids), 'document')}, sorted the keys and wrote the B-tree"
        self.push(Step(label=f"Scan {self.coll} and build index {created}", ms=round(rt, 3), detail=detail))
        if ids and not existed:
            self.push(Touch(kind="scan", target=self.coll, ids=ids))
        await self.snap()
        self.push(Result(columns=["index"], rows=[[created]]))
        self.push(Done(rowsExamined=0 if existed else len(ids), rowsOut=0, locks="exclusive collection lock only at the start and end of the build"))


adapter = MongoAdapter()
