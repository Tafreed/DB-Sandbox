"""Neo4j adapter: real Cypher, steps from PROFILE, touches from returned ids and a before/after diff.

How it maps Neo4j onto the contract:

* Steps come from the PROFILE plan, walked bottom-up (leaf operators first). Labels follow the
  mock's style (`NodeIndexSeek :Person(name)`, `NodeByLabelScan :Person`, `Expand (a)-[:FRIEND]-(f)`,
  `Filter`, `Produce N result rows`, `Create N nodes, M relationships`, `Set city on N nodes`,
  `Delete N nodes and M relationships`). Each step's detail carries the operator's real rows and
  db hits. The server time (`result_available_after` + `result_consumed_after`) is split across the
  operators in proportion to their db hits (+1 each, so cheap operators don't show 0 ms). Writes
  add a `Commit to the transaction log` step whose time is the measured commit round trip.
* Read touches: scans highlight every node of the scanned label; each operator that binds new
  variables highlights the nodes and relationships it bound. Those come from a probe that reruns
  the query's leading MATCH/WHERE part with `RETURN *` (anonymous pattern parts are named
  `anon_N`, as Neo4j names them in the plan). `Produce` highlights the nodes and relationships in
  the returned records.
* Write, update and delete touches come from diffing the graph before the query and inside the
  same transaction right after it, before commit. Node locks are the nodes Neo4j write-locks:
  updated and deleted nodes and the existing end nodes of created or deleted relationships.
* Errors are Neo4j's own messages (e.g. ConstraintValidationFailed "still has relationships",
  raised at commit), with positions shifted back to the user's text and internal node ids mapped
  to the snapshot's ids.

Sandboxes and their limit: Neo4j Community has a single database, so every node carries a `sb`
property and seed, reset and snapshot filter by it. A Cypher query can't be confined to one `sb`
without rewriting it, so user queries run in the "default" sandbox only; any other sandbox gets
an Error from execute() and validate() (reset/snapshot of other sandboxes just see an empty graph).
Nodes the user creates are stamped with `sb`, a short stable id `sid` and layout `x`/`y` in the same
transaction. Relationships get `sid` too. These four bookkeeping properties are hidden from the
snapshot and from results, but a user query can still see them with `properties(n)` or `keys(n)`.
"""
from __future__ import annotations

import json
import logging
import re
import time
import zlib
from typing import Any, AsyncIterator, Literal

from neo4j import AsyncGraphDatabase, Query
from neo4j.exceptions import Neo4jError
from neo4j.graph import Node, Path, Relationship

from .. import config
from ..contract import Data, Diagnostic, Done, Error, ExecEvent, Preset, Release, Result, Step, Touch

logging.getLogger("neo4j.notifications").setLevel(logging.ERROR)  # EXPLAIN warnings are returned by validate()

DEFAULT = "default"
HIDDEN = {"sb", "sid", "x", "y"}
DB = "neo4j"
OFFSET = len("PROFILE\n")  # queries are sent as "PROFILE\n" + text, so positions shift by one line

# The "shop" graph from frontend/src/data/mock/neo.ts, ids and layout included.
SEED_NODES = [
    ("ana", "Person", {"name": "Ana", "city": "Lisbon"}, 140, 70),
    ("ben", "Person", {"name": "Ben", "city": "Austin"}, 300, 150),
    ("chen", "Person", {"name": "Chen", "city": "Osaka"}, 150, 250),
    ("dee", "Person", {"name": "Dee", "city": "Austin"}, 310, 320),
    ("eli", "Person", {"name": "Eli", "city": "Berlin"}, 60, 160),
    ("kb", "Product", {"name": "Keyboard", "price": 49}, 560, 60),
    ("mo", "Product", {"name": "Mouse", "price": 25}, 600, 160),
    ("mn", "Product", {"name": "Monitor", "price": 189}, 560, 260),
    ("wc", "Product", {"name": "Webcam", "price": 59}, 470, 340),
]
SEED_EDGES = [
    ("FRIEND", "ana", "ben"), ("FRIEND", "ben", "chen"), ("FRIEND", "chen", "dee"), ("FRIEND", "ana", "eli"),
    ("BOUGHT", "ana", "mo"), ("BOUGHT", "ana", "mn"), ("BOUGHT", "ben", "mn"), ("BOUGHT", "ben", "kb"),
    ("BOUGHT", "dee", "mo"), ("BOUGHT", "eli", "wc"),
]
SEED_ORDER = {sid: i for i, (sid, *_) in enumerate(SEED_NODES)}

PRESETS = [
    Preset(name="Friends of Ana bought", blurb="Two hops, no joins",
           query='MATCH (a:Person {name: "Ana"})-[:FRIEND]-(f)-[:BOUGHT]->(p:Product)\nRETURN f.name AS friend, p.name AS product'),
    Preset(name="Who bought a Monitor", blurb="Follow relationships backwards",
           query='MATCH (p:Person)-[:BOUGHT]->(m:Product {name: "Monitor"})\nRETURN p.name, p.city'),
    Preset(name="Friends of friends", blurb="Recommendation-style traversal",
           query='MATCH (a:Person {name: "Ben"})-[:FRIEND]-(f)-[:FRIEND]-(fof)\nWHERE fof.name <> "Ben"\nRETURN DISTINCT fof.name'),
    Preset(name="Add a purchase", blurb="Locks both nodes, writes a relationship",
           query='MATCH (c:Person {name: "Chen"}), (m:Product {name: "Mouse"})\nCREATE (c)-[:BOUGHT]->(m)'),
    Preset(name="Add a person", blurb="Create a node and a relationship",
           query='MATCH (d:Person {name: "Dee"})\nCREATE (f:Person {name: "Fay", city: "Lisbon"})-[:FRIEND]->(d)'),
    Preset(name="Delete with relationships", blurb="Fails without DETACH",
           query='MATCH (e:Person {name: "Eli"})\nDELETE e'),
]

NOTE = "Each hop follows a pointer stored on the node, so cost depends on paths walked, not table size."


# ---------------------------------------------------------------- small helpers

def plural(n: int, word: str) -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


def eid_num(eid: str) -> int:
    tail = eid.rsplit(":", 1)[-1]
    return int(tail) if tail.isdigit() else 0


def h(s: str) -> int:
    return zlib.crc32(s.encode())


def closest(word: str, options) -> str | None:
    def lev(a: str, b: str) -> int:
        prev = list(range(len(b) + 1))
        for i, ca in enumerate(a, 1):
            cur = [i]
            for j, cb in enumerate(b, 1):
                cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca.lower() != cb.lower())))
            prev = cur
        return prev[-1]
    best = min(options, key=lambda o: lev(word, o), default=None)
    return best if best is not None and lev(word, best) <= max(2, len(word) // 3) else None


def segments(q: str):
    """Split text into (is_quoted, chunk) so rewrites never touch string literals or `names`."""
    out, i, start, n = [], 0, 0, len(q)
    while i < n:
        c = q[i]
        if c in "'\"`":
            if start < i:
                out.append((False, q[start:i]))
            j = i + 1
            while j < n and q[j] != c:
                j += 2 if q[j] == "\\" else 1
            out.append((True, q[i:j + 1]))
            i = start = j + 1
        elif q.startswith("//", i):
            j = q.find("\n", i)
            j = n if j < 0 else j
            if start < i:
                out.append((False, q[start:i]))
            out.append((True, q[i:j]))
            i = start = j
        else:
            i += 1
    if start < n:
        out.append((False, q[start:]))
    return out


CLAUSE_END = re.compile(r"\b(RETURN|WITH|CREATE|MERGE|SET|DELETE|DETACH|REMOVE|UNWIND|CALL|FOREACH|ORDER|SKIP|LIMIT|UNION|LOAD|FINISH)\b", re.I)


def probe_query(q: str) -> str | None:
    """The query's leading MATCH/WHERE part + RETURN *, with anonymous pattern parts named anon_N."""
    if not re.match(r"\s*(OPTIONAL\s+)?MATCH\b", q, re.I):
        return None
    depth, cut, parts = 0, None, []
    for quoted, chunk in segments(q):
        if quoted:
            parts.append(chunk)
            continue
        kept = []
        for tok in re.split(r"([()\[\]{}])", chunk):
            if tok in "([{" and tok:
                depth += 1
            elif tok in ")]}" and tok:
                depth -= 1
            elif depth == 0 and (m := CLAUSE_END.search(tok)):
                kept.append(tok[:m.start()])
                cut = True
                break
            kept.append(tok)
        parts.append("".join(kept))
        if cut:
            break
    if not cut:
        return None
    counter = iter(range(1000))
    named = []
    for quoted, chunk in segments("".join(parts)):
        if not quoted:
            chunk = re.sub(r"(?<![\w`])\(\s*(?=[:){])|-\[\s*(?=[:\]*{])",
                           lambda m: f"{m.group(0)}anon_{next(counter)}", chunk)
        named.append(chunk)
    return "".join(named).rstrip() + f"\nRETURN * LIMIT {config.MAX_ROWS}"


def fix_position(msg: str) -> str:
    """Neo4j's message, first line only, with line/offset shifted back past our PROFILE/EXPLAIN line."""
    first = msg.strip().split("\n")[0]
    return re.sub(r"\(line (\d+), column (\d+) \(offset: (\d+)\)\)",
                  lambda m: f"(line {int(m[1]) - 1}, column {m[2]})", first)


def plain_props(p: dict) -> dict:
    return {k: jsonable(v) for k, v in p.items() if k not in HIDDEN}


def jsonable(v: Any) -> Any:
    if isinstance(v, Node):
        return f"(:{':'.join(sorted(v.labels))} {json.dumps(plain_props(dict(v)), separators=(',', ':'))})"
    if isinstance(v, Relationship):
        return f"[:{v.type}]"
    if isinstance(v, Path):
        out = jsonable(v.nodes[0])
        for r, n in zip(v.relationships, v.nodes[1:]):
            fwd = r.start_node.element_id != n.element_id
            out += f"-{jsonable(r)}->" if fwd else f"<-{jsonable(r)}-"
            out += jsonable(n)
        return out
    if isinstance(v, (list, tuple)):
        return [jsonable(x) for x in v]
    if isinstance(v, dict):
        return {k: jsonable(x) for k, x in v.items()}
    if v is None or isinstance(v, (bool, int, float, str)):
        return v
    return str(v)


def entities(v: Any):
    """Every Node and Relationship inside a returned value."""
    if isinstance(v, (Node, Relationship)):
        yield v
    elif isinstance(v, Path):
        yield from v.nodes
        yield from v.relationships
    elif isinstance(v, (list, tuple)):
        for x in v:
            yield from entities(x)
    elif isinstance(v, dict):
        for x in v.values():
            yield from entities(x)


# ---------------------------------------------------------------- plan → steps

READ_OPS = ("Scan", "Seek", "Expand")
SKIP_OPS = {"EmptyResult", "Argument"}
WRITE_OPS = {"Create", "Merge", "SetProperty", "SetNodeProperty", "SetRelationshipProperty", "SetProperties",
             "SetNodeProperties", "SetPropertiesFromMap", "SetNodePropertiesFromMap",
             "SetRelationshipPropertiesFromMap", "SetLabels", "RemoveLabels", "Delete", "DetachDelete",
             "DeleteNode", "DetachDeleteNode", "DeleteRelationship", "DeleteExpression", "DetachDeleteExpression"}


def op_name(p: dict) -> str:
    return p["operatorType"].split("@")[0]


def walk(p: dict, out: list) -> list:
    """Bottom-up: children first, so leaf scans come before the operators that use them."""
    for c in p.get("children", []):
        walk(c, out)
    out.append(p)
    return out


def clean_pattern(details: str) -> str:
    s = re.sub(r"\banon_\d+", "", details)
    return re.sub(r"\(\s*:", "(:", s)


def step_label(p: dict, counters, n_rows: int) -> str:
    op = op_name(p)
    d = p.get("args", {}).get("Details", "") or ""
    if "Seek" in op or "IndexScan" in op or "IndexContainsScan" in op or "IndexEndsWithScan" in op:
        m = re.search(r"\w+:(\w+)\(([^)]*)\)", d)
        base = "NodeIndexSeek" if op.startswith("Node") and "Seek" in op else op
        return f"{base} :{m[1]}({m[2]})" if m else op
    if op == "NodeByLabelScan":
        m = re.search(r":(\w+)", d)
        return f"NodeByLabelScan :{m[1]}" if m else op
    if op == "AllNodesScan":
        return op
    if "Expand" in op:
        m = re.search(r"\(.*\)", d)
        return f"Expand {clean_pattern(m[0])}" if m else "Expand"
    if "RelationshipTypeScan" in op:
        return f"{op} {clean_pattern(d)}"
    if op == "Filter":
        return "Filter"
    if op == "ProduceResults":
        return f"Produce {plural(n_rows, 'result row')}"
    if op in ("Create", "Merge"):
        return f"Create {plural(counters.nodes_created, 'node')}, {plural(counters.relationships_created, 'relationship')}"
    if op.startswith("Set") or op == "RemoveLabels":
        keys = re.findall(r"\w+\.(\w+)\s*=", d)
        what = ", ".join(dict.fromkeys(keys)) or ("labels" if "Label" in op else "properties")
        return f"Set {what} on {plural(int(p.get('rows', 0)), 'node')}"
    if "Delete" in op:
        return f"Delete {plural(counters.nodes_deleted, 'node')} and {plural(counters.relationships_deleted, 'relationship')}"
    return op


def step_detail(p: dict, explain: bool) -> str:
    a = p.get("args", {})
    d = a.get("Details", "")
    d = re.sub(r"\banon_\d+", "", d) if d else ""
    if explain:
        stats = f"about {round(float(a.get('EstimatedRows', 0)))} rows estimated"
    else:
        rows, hits = int(p.get("rows", a.get("Rows", 0))), int(p.get("dbHits", a.get("DbHits", 0)))
        stats = f"{plural(rows, 'row')} · {plural(hits, 'db hit')}"
    return f"{stats} · {d}" if d and len(d) <= 80 else stats


# ---------------------------------------------------------------- adapter

class Neo4jAdapter:
    id = "neo"
    lang = "cypher"
    label = "Neo4j"
    presets = PRESETS

    def __init__(self) -> None:
        self.driver = None

    async def connect(self) -> None:
        if self.driver is None:
            self.driver = AsyncGraphDatabase.driver(config.NEO4J_URL, auth=config.NEO4J_AUTH)
        await self.driver.verify_connectivity()
        await self._indexes()
        async with self.driver.session(database=DB) as s:
            r = await s.run("MATCH (n) RETURN count(n) AS c")
            if (await r.single())["c"] == 0:
                await self.reset(DEFAULT)

    async def close(self) -> None:
        if self.driver is not None:
            await self.driver.close()
            self.driver = None

    async def health(self) -> bool:
        try:
            if self.driver is None:
                await self.connect()
            await self.driver.verify_connectivity()
            return True
        except Exception:
            return False

    async def _ensure(self):
        if self.driver is None:
            await self.connect()
        return self.driver

    async def _indexes(self) -> None:
        async with self.driver.session(database=DB) as s:
            for label in ("Person", "Product"):
                await (await s.run(f"CREATE INDEX {label.lower()}_name IF NOT EXISTS FOR (n:{label}) ON (n.name)")).consume()
            await (await s.run("CALL db.awaitIndexes(10)")).consume()

    # -------------------------------------------------------------- data

    async def reset(self, sandbox: str, mode: Literal["seeded", "empty"] = "seeded") -> None:
        d = await self._ensure()
        async with d.session(database=DB) as s:
            # The default sandbox owns any unstamped node too (user queries only run there).
            where = "n.sb = $sb OR n.sb IS NULL" if sandbox == DEFAULT else "n.sb = $sb"
            await (await s.run(f"MATCH (n) WHERE {where} DETACH DELETE n", sb=sandbox)).consume()
            if mode == "seeded" and sandbox == DEFAULT:
                nodes = [{"sid": i, "label": l, "props": p, "x": x, "y": y} for i, l, p, x, y in SEED_NODES]
                edges = [{"sid": f"r{i}", "type": t, "a": a, "b": b} for i, (t, a, b) in enumerate(SEED_EDGES)]
                for label in ("Person", "Product"):
                    await (await s.run(
                        f"UNWIND $rows AS r CREATE (n:{label}) SET n = r.props, n.sb = $sb, n.sid = r.sid, n.x = r.x, n.y = r.y",
                        rows=[n for n in nodes if n["label"] == label], sb=sandbox)).consume()
                for t in ("FRIEND", "BOUGHT"):
                    await (await s.run(
                        f"UNWIND $rows AS r MATCH (a {{sb: $sb, sid: r.a}}), (b {{sb: $sb, sid: r.b}}) CREATE (a)-[e:{t} {{sid: r.sid}}]->(b)",
                        rows=[e for e in edges if e["type"] == t], sb=sandbox)).consume()
        await self._indexes()

    async def _graph(self, run, sandbox: str) -> tuple[dict, dict, dict]:
        """(EngineData, elementId→sid for nodes, elementId→sid for edges). `run` is session.run or tx.run."""
        r = await run("MATCH (n) WHERE n.sb = $sb RETURN elementId(n) AS eid, n.sid AS sid, labels(n) AS labels, "
                      "properties(n) AS props", sb=sandbox)
        rows = [rec async for rec in r]
        r = await run("MATCH (a)-[e]->(b) WHERE a.sb = $sb AND b.sb = $sb RETURN elementId(e) AS eid, e.sid AS sid, "
                      "type(e) AS type, coalesce(a.sid, elementId(a)) AS a, coalesce(b.sid, elementId(b)) AS b", sb=sandbox)
        erows = [rec async for rec in r]
        rows.sort(key=lambda x: (SEED_ORDER.get(x["sid"], 1000), eid_num(x["eid"])))
        erows.sort(key=lambda x: (int(x["sid"][1:]) if re.fullmatch(r"r\d+", x["sid"] or "") else 10**9, eid_num(x["eid"])))
        nodes, nmap, emap = [], {}, {}
        for x in rows:
            sid = x["sid"] or x["eid"]
            nmap[x["eid"]] = sid
            p = x["props"]
            label = x["labels"][0] if x["labels"] else ""
            px, py = p.get("x"), p.get("y")
            if not isinstance(px, (int, float)) or not isinstance(py, (int, float)):
                px, py = 120 + h(sid) % 440, 60 + (h(sid) >> 9) % 280
            nodes.append({"id": sid, "label": label, "props": plain_props(p), "x": px, "y": py})
        edges = []
        for x in erows:
            sid = x["sid"] or x["eid"]
            emap[x["eid"]] = sid
            edges.append({"id": sid, "type": x["type"], "from": x["a"], "to": x["b"]})
        return {"kind": "graph", "nodes": nodes, "edges": edges}, nmap, emap

    async def snapshot(self, sandbox: str) -> dict[str, Any]:
        d = await self._ensure()
        async with d.session(database=DB) as s:
            return (await self._graph(s.run, sandbox))[0]

    async def _stamp(self, tx, sandbox: str, before: dict) -> None:
        """Give new nodes/relationships the bookkeeping properties (sb, sid, x, y), inside the user's transaction."""
        r = await tx.run("MATCH (n) WHERE n.sb IS NULL OPTIONAL MATCH (n)--(m) WHERE m.x IS NOT NULL "
                         "WITH n, collect(m)[0] AS a RETURN elementId(n) AS eid, labels(n) AS labels, n.name AS name, "
                         "a.x AS ax, a.y AS ay")
        new_nodes = [rec async for rec in r]
        r = await tx.run("MATCH ()-[e]->() WHERE e.sid IS NULL RETURN elementId(e) AS eid")
        new_edges = [rec["eid"] async for rec in r]
        if not new_nodes and not new_edges:
            return
        r = await tx.run("MATCH (n) WHERE n.sid IS NOT NULL RETURN n.sid AS s UNION ALL MATCH ()-[e]->() WHERE e.sid IS NOT NULL RETURN e.sid AS s")
        taken = {rec["s"] async for rec in r}
        nums = [int(m[1]) for s in taken if (m := re.search(r"(?:^r|_)(\d+)$", str(s)))]
        counter = max(nums + [len(SEED_EDGES) - 1]) + 1
        rows = []
        for x in new_nodes:
            label = (x["labels"] or ["node"])[0].lower()
            name = re.sub(r"\W+", "_", str(x["name"]).lower()).strip("_") if x["name"] is not None else ""
            if name and re.match(r"[a-z]", name) and name not in taken:
                sid = name
            else:
                sid, counter = f"{label}_{counter}", counter + 1
            taken.add(sid)
            if x["ax"] is not None and x["ay"] is not None:
                px, py = max(50, x["ax"] - 90 + h(sid) % 40), max(40, x["ay"] - 60)
            else:
                px, py = 120 + h(sid) % 440, 60 + (h(sid) >> 9) % 280
            rows.append({"eid": x["eid"], "sid": sid, "x": px, "y": py})
        erows = []
        for eid in new_edges:
            erows.append({"eid": eid, "sid": f"r{counter}"})
            counter += 1
        await (await tx.run("UNWIND $rows AS r MATCH (n) WHERE elementId(n) = r.eid "
                            "SET n.sb = $sb, n.sid = r.sid, n.x = coalesce(n.x, r.x), n.y = coalesce(n.y, r.y)",
                            rows=rows, sb=sandbox)).consume()
        await (await tx.run("UNWIND $rows AS r MATCH ()-[e]->() WHERE elementId(e) = r.eid SET e.sid = r.sid",
                            rows=erows)).consume()

    # -------------------------------------------------------------- validate

    async def validate(self, sandbox: str, query: str) -> list[Diagnostic]:
        lines = query.split("\n")
        out: list[Diagnostic] = []

        def at(line: int, col: int, msg: str, sev: str, length: int | None = None) -> Diagnostic:
            text = lines[line - 1] if 0 < line <= len(lines) else ""
            if length is None:
                m = re.match(r"[\w`]+|\S", text[col - 1:])
                length = len(m[0]) if m else 1
            return Diagnostic(message=msg, line=line, col=col, endCol=col + max(1, length), severity=sev)

        if sandbox != DEFAULT:
            return [at(1, 1, f'Neo4j queries run in the "default" sandbox only, not "{sandbox}".', "error",
                       len(lines[0]) or 1)]
        q = query.strip().rstrip(";")
        if not q:
            return []
        d = await self._ensure()
        graph = await self.snapshot(sandbox)
        labels = sorted({n["label"] for n in graph["nodes"]})
        types = sorted({e["type"] for e in graph["edges"]})
        keys = sorted({k for n in graph["nodes"] for k in n["props"]})
        lead = len(query) - len(query.lstrip())
        lead_lines = query[:lead].count("\n")
        try:
            async with d.session(database=DB) as s:
                r = await s.run("EXPLAIN\n" + q)
                summary = await r.consume()
        except Neo4jError as e:
            msg = e.message or str(e)
            m = re.search(r"\(line (\d+), column (\d+)", msg)
            line, col = (int(m[1]) - 1 + lead_lines, int(m[2])) if m else (1, 1)
            if m and line == lead_lines + 1:
                col += lead - query.rfind("\n", 0, lead) - 1 if lead_lines else lead
            return [at(line, col, fix_position(msg).replace(m[0] + ")", "").rstrip(" (") if m else fix_position(msg), "error")]
        seen = set()
        for g in summary.gql_status_objects:
            if str(getattr(g, "raw_severity", "")).upper() != "WARNING" or g.position is None:
                continue
            line, col = g.position.line - 1 + lead_lines, g.position.column
            desc = g.status_description.removeprefix("warn: ")
            name = (re.search(r"`([^`]+)`", desc) or [None, ""])[1]
            if g.gql_status == "01N50":
                desc, pool = f"Label {name} isn't in the graph yet", labels
            elif g.gql_status == "01N51":
                desc, pool = f"Relationship type {name} isn't in the graph yet", types
            elif g.gql_status == "01N52":
                desc, pool = f"Property {name} isn't in the graph yet", keys
            else:
                pool = []
            s = closest(name, pool) if name and pool else None
            seen.add((line, col))
            out.append(at(line, col, desc + (f". Did you mean {s}?" if s else ""), "warning", len(name) or None))
        # Like the mock: labels and types that Neo4j knows as tokens but that no node in the graph has now.
        for i, l in enumerate(lines, 1):
            for pat, pool, what in ((r"\(\s*\w*\s*:\s*(\w+)", labels, "Label"), (r"\[\s*\w*\s*:\s*(\w+)", types, "Relationship type")):
                for m in re.finditer(pat, l):
                    word, col = m[1], m.start(1) + 1
                    if word in pool or (i, col) in seen:
                        continue
                    s = closest(word, pool)
                    out.append(at(i, col, f"{what} {word} isn't in the graph yet" + (f". Did you mean {s}?" if s else ""),
                                  "warning", len(word)))
        return out

    # -------------------------------------------------------------- execute

    async def execute(self, sandbox: str, query: str, explain_only: bool = False) -> AsyncIterator[ExecEvent]:
        try:
            async for ev in self._execute(sandbox, query, explain_only):
                yield ev
        except Neo4jError as e:
            yield Error(message=fix_position(e.message or str(e)))
        except Exception as e:  # connection problems and the like
            yield Error(message=str(e) or type(e).__name__)

    async def _execute(self, sandbox: str, query: str, explain_only: bool):
        if sandbox != DEFAULT:
            yield Error(message=f'Neo4j Community has one database, so Cypher runs in the "default" sandbox only, '
                                f'not "{sandbox}".')
            return
        q = query.strip()
        while q.endswith(";"):
            q = q[:-1].rstrip()
        if not q:
            yield Error(message="Type a Cypher query first.")
            return
        m = re.match(r"(EXPLAIN|PROFILE)\b\s*", q, re.I)
        if m:
            explain_only = explain_only or m[1].upper() == "EXPLAIN"
            q = q[m.end():]
        d = await self._ensure()
        timeout = config.STATEMENT_TIMEOUT_MS / 1000

        if re.match(r"(CREATE|DROP)\s+(INDEX|CONSTRAINT|RANGE|TEXT|POINT|FULLTEXT|VECTOR|LOOKUP|OR\s+REPLACE)\b|SHOW\b", q, re.I):
            async for ev in self._schema(d, q, explain_only, timeout):
                yield ev
            return

        if explain_only:
            async with d.session(database=DB) as s:
                summary = await (await s.run("EXPLAIN\n" + q)).consume()
            ops = [p for p in walk(summary.plan, []) if op_name(p) not in SKIP_OPS]
            for p in ops:
                label = step_label(p, summary.counters, 0) if op_name(p) != "ProduceResults" else "Produce result rows"
                yield Step(label=label, ms=0, detail=step_detail(p, True))
            yield Step(label="Explain only: nothing ran", ms=0)
            yield Done(rowsExamined=0, rowsOut=0, locks="none: plan only", note="Estimates from the Neo4j planner.")
            return

        async with d.session(database=DB) as s:
            before, nmap, emap = await self._graph(s.run, sandbox)
            # Probe: what each pattern variable bound to (read touches per step).
            bound: dict[str, list] = {}
            pq = probe_query(q)
            if pq:
                try:
                    r = await s.run(Query(pq, timeout=timeout))
                    async for rec in r:
                        for k, v in rec.items():
                            bound.setdefault(k, []).append(v)
                except Neo4jError:
                    bound = {}

            tx = await s.begin_transaction(timeout=timeout)
            try:
                r = await tx.run("PROFILE\n" + q)
                keys = list(r.keys())
                records = []
                async for rec in r:
                    if len(records) < config.MAX_ROWS:
                        records.append(rec)
                summary = await r.consume()
                c = summary.counters
                writes = c.contains_updates
                after = after_n = after_e = None
                if writes:
                    await self._stamp(tx, sandbox, before)
                    after, after_n, after_e = await self._graph(tx.run, sandbox)
            except BaseException:
                await tx.close()  # rolls back
                raise

            ops = [p for p in walk(summary.profile, []) if op_name(p) not in SKIP_OPS]
            if writes or not keys:
                ops = [p for p in ops if not (op_name(p) == "ProduceResults" and not keys)]
            total_ms = float(summary.result_available_after or 0) + float(summary.result_consumed_after or 0)
            weights = [int(p.get("dbHits", 0)) + 1 for p in ops]
            wsum = sum(weights) or 1

            # Diff before → after (inside the transaction, before commit).
            node_ids = lambda g: {n["id"]: n for n in g["nodes"]}
            edge_ids = lambda g: {e["id"]: e for e in g["edges"]}
            bn, be = node_ids(before), edge_ids(before)
            created_n = created_e = updated_n = deleted_n = deleted_e = []
            if writes:
                an, ae = node_ids(after), edge_ids(after)
                created_n = [i for i in an if i not in bn]
                deleted_n = [i for i in bn if i not in an]
                updated_n = [i for i in an if i in bn and (an[i]["props"] != bn[i]["props"] or an[i]["label"] != bn[i]["label"])]
                created_e = [i for i in ae if i not in be]
                deleted_e = [i for i in be if i not in ae]
                ends = {x for i in created_e for x in (ae[i]["from"], ae[i]["to"])} | \
                       {x for i in deleted_e for x in (be[i]["from"], be[i]["to"])}
                locks = list(dict.fromkeys(updated_n + deleted_n + [x for x in ends if x in bn and x not in deleted_n]))
            else:
                locks = []

            def ids_of(values, want) -> list:
                out = []
                for v in values:
                    for ent in entities(v):
                        if isinstance(ent, Node) and want == "node":
                            sid = nmap.get(ent.element_id) or (after_n or {}).get(ent.element_id)
                        elif isinstance(ent, Relationship) and want == "edge":
                            sid = emap.get(ent.element_id) or (after_e or {}).get(ent.element_id)
                        else:
                            continue
                        if sid is not None:
                            out.append(sid)
                return list(dict.fromkeys(out))

            examined = 0
            wrote = False
            last_write = max((i for i, p in enumerate(ops) if op_name(p) in WRITE_OPS or "Delete" in op_name(p)), default=-1)
            for i, p in enumerate(ops):
                op = op_name(p)
                ms = round(total_ms * weights[i] / wsum, 3)
                if any(k in op for k in READ_OPS):
                    examined += int(p.get("rows", 0))
                if i == last_write and locks:
                    yield Touch(kind="lock", target="node", ids=locks, by="you")
                if op == "ProduceResults":
                    yield Step(label=step_label(p, c, len(records)), ms=ms, detail=step_detail(p, False))
                    vals = [v for rec in records for v in rec.values()]
                    for want in ("node", "edge"):
                        ids = ids_of(vals, want)
                        if ids:
                            yield Touch(kind="read", target=want, ids=ids)
                    continue
                yield Step(label=step_label(p, c, len(records)), ms=ms, detail=step_detail(p, False))
                if op in ("NodeByLabelScan", "AllNodesScan"):
                    lab = re.search(r":(\w+)", p.get("args", {}).get("Details", "") or "")
                    scanned = [n["id"] for n in before["nodes"] if op == "AllNodesScan" or (lab and n["label"] == lab[1])]
                    if scanned:
                        yield Touch(kind="scan", target="node", ids=scanned)
                if bound:
                    child_ids = {x for ch in p.get("children", []) for x in ch.get("identifiers", [])}
                    new = [x for x in p.get("identifiers", []) if x not in child_ids and x in bound]
                    for want in ("edge", "node"):
                        ids = ids_of([v for x in new for v in bound[x]], want)
                        if ids:
                            yield Touch(kind="read", target=want, ids=ids)
                if i == last_write and writes:
                    wrote = True
                    if deleted_n:
                        yield Touch(kind="delete", target="node", ids=deleted_n)
                    if deleted_e:
                        yield Touch(kind="delete", target="edge", ids=deleted_e)
                    yield Data(data=after)
                    if created_n:
                        yield Touch(kind="write", target="node", ids=created_n)
                    if created_e:
                        yield Touch(kind="write", target="edge", ids=created_e)
                    if updated_n:
                        yield Touch(kind="update", target="node", ids=updated_n)

            if writes and not wrote:  # a write we couldn't pin on an operator
                if locks:
                    yield Touch(kind="lock", target="node", ids=locks, by="you")
                yield Data(data=after)
                for kind, target, ids in (("delete", "node", deleted_n), ("delete", "edge", deleted_e),
                                          ("write", "node", created_n), ("write", "edge", created_e),
                                          ("update", "node", updated_n)):
                    if ids:
                        yield Touch(kind=kind, target=target, ids=ids)

            t0 = time.perf_counter()
            try:
                await tx.commit()
            except Neo4jError as e:
                ms = round((time.perf_counter() - t0) * 1000, 3)
                msg = fix_position(e.message or str(e))
                if "still has relationships" in msg and deleted_n:
                    attached = [x["id"] for x in before["edges"] if x["from"] in deleted_n or x["to"] in deleted_n]
                    yield Touch(kind="read", target="edge", ids=attached)
                    yield Step(label="Check for relationships", ms=ms,
                               detail=f"{plural(len(attached), 'relationship')} still attached · checked at commit")
                    # Neo4j names the node by its internal id; show the id the graph view uses.
                    for eid, sid in nmap.items():
                        msg = msg.replace(f"node<{eid_num(eid)}>", f"node<{sid}>") if sid in deleted_n else msg
                    if after is not None:
                        yield Data(data=before)
                if locks:
                    yield Release(target="node", ids=locks)
                yield Error(message=msg)
                return
            finally:
                await tx.close()
            commit_ms = round((time.perf_counter() - t0) * 1000, 3)

            if writes:
                yield Step(label="Commit to the transaction log", ms=commit_ms, detail="measured commit round trip")
                if locks:
                    yield Release(target="node", ids=locks)

            if keys:
                rows = [[jsonable(v) for v in rec.values()] for rec in records]
                more = summary.profile.get("rows", len(rows)) if summary.profile else len(rows)
                msg = f"Showing the first {config.MAX_ROWS} rows." if more > len(rows) else None
                yield Result(columns=keys, rows=rows, message=msg)
                out = len(rows)
            else:
                names = [("nodesCreated", c.nodes_created), ("relationshipsCreated", c.relationships_created),
                         ("propertiesSet", c.properties_set), ("labelsAdded", c.labels_added),
                         ("labelsRemoved", c.labels_removed), ("nodesDeleted", c.nodes_deleted),
                         ("relationshipsDeleted", c.relationships_deleted)]
                shown = [(n, v) for n, v in names if v] or ([] if writes else [])
                if c.nodes_created or c.relationships_created:
                    shown = [("nodesCreated", c.nodes_created), ("relationshipsCreated", c.relationships_created)] + \
                            [x for x in shown if x[0] not in ("nodesCreated", "relationshipsCreated")]
                elif c.nodes_deleted:
                    shown = [("nodesDeleted", c.nodes_deleted), ("relationshipsDeleted", c.relationships_deleted)] + \
                            [x for x in shown if x[0] not in ("nodesDeleted", "relationshipsDeleted")]
                yield Result(columns=[n for n, _ in shown], rows=[[v for _, v in shown]] if shown else [],
                             message=None if shown else "No changes.")
                out = c.nodes_created + c.relationships_created + c.nodes_deleted + c.relationships_deleted or c.properties_set
            hits = sum(int(p.get("dbHits", 0)) for p in walk(summary.profile, [])) if summary.profile else 0
            yield Done(rowsExamined=examined, rowsOut=out,
                       locks=f"{plural(len(locks), 'node lock')} until commit" if locks else ("none" if writes else "none: read"),
                       note=f"{NOTE} {plural(hits, 'db hit')} in total." if not writes else f"{plural(hits, 'db hit')} in total.")

    async def _schema(self, d, q: str, explain_only: bool, timeout: float):
        """Index/constraint commands and SHOW can't be profiled; run them as they are."""
        if explain_only:
            yield Step(label="Explain only: nothing ran", ms=0)
            yield Done(rowsExamined=0, rowsOut=0, locks="none: plan only")
            return
        async with d.session(database=DB) as s:
            r = await s.run(Query(q, timeout=timeout))
            keys = list(r.keys())
            records = [rec async for rec in r][: config.MAX_ROWS]
            summary = await r.consume()
        ms = float(summary.result_available_after or 0) + float(summary.result_consumed_after or 0)
        c = summary.counters
        if keys:
            yield Step(label=f"Produce {plural(len(records), 'result row')}", ms=ms)
            yield Result(columns=keys, rows=[[jsonable(v) for v in rec.values()] for rec in records])
            yield Done(rowsExamined=len(records), rowsOut=len(records), locks="none: read")
            return
        changes = [(n, v) for n, v in (("indexesAdded", c.indexes_added), ("indexesRemoved", c.indexes_removed),
                                       ("constraintsAdded", c.constraints_added), ("constraintsRemoved", c.constraints_removed)) if v]
        yield Step(label="Schema change", ms=ms, detail=", ".join(f"{n}: {v}" for n, v in changes) or "already in place")
        yield Result(columns=[n for n, _ in changes], rows=[[v for _, v in changes]] if changes else [],
                     message=None if changes else "No changes.")
        yield Done(rowsExamined=0, rowsOut=sum(v for _, v in changes), locks="schema lock until commit")


adapter = Neo4jAdapter()
