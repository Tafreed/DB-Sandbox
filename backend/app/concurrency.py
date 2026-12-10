"""Concurrency and isolation labs on real PostgreSQL transactions.

Each lab owns a schema `lab_<id>` (seeded with the txlab tables) and two dedicated
connections, T1 and T2. Statements run as background tasks, so a statement that is
blocked on a row lock really is blocked inside Postgres; the API reports it as
`waiting` after ~150 ms with the blocker from `pg_blocking_pids()` and the lock from
`pg_locks`, and logs it as `resumed` when Postgres lets it continue.

Every signal comes from Postgres itself:
- waits: `pg_blocking_pids()` + `pg_locks` (tuple lock → ctid → primary key)
- row locks held: the `pgrowlocks` extension joined on ctid (tracked keys as a fallback)
- xids: `pg_stat_activity.backend_xid`
- errors: Postgres's own messages (deadlock detected, could not serialize access …)

To report which rows a statement touched, simple single-table statements are run with
the primary key added (`id AS __pk` / `array_agg(id)` / `RETURNING id`); the helper
column is hidden from the result.

Shapes mirror `frontend/src/data/mock/txlab.ts` (StepOut, TxState) so the screens can
switch between the simulated engine and this one.
"""
from __future__ import annotations

import asyncio
import re
import secrets
import time
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any, Literal

import psycopg
from fastapi import APIRouter, HTTPException
from psycopg import sql
from psycopg.pq import TransactionStatus
from pydantic import BaseModel

from . import config

router = APIRouter(prefix="/api/concurrency", tags=["concurrency"])

# ---------------------------------------------------------------- settings
WAIT_REPORT_S = 0.15          # report `waiting` if a statement has not finished by then
STATEMENT_TIMEOUT = "10s"
DEADLOCK_TIMEOUT = "100ms"    # < WAIT_REPORT_S, so the second waiter in a cycle is the victim
IDLE_EXPIRY_S = 15 * 60
MAX_LABS = 20
MAX_ROWS = config.MAX_ROWS
LAB_ROLE = "dbsandbox_lab"    # non-superuser role the lab connections switch to

Tx = Literal["T1", "T2"]
LEVELS = ["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"]

# Same tables and rows as txlab.ts seedTables().
SEED_SQL = """
CREATE TABLE accounts  (id int PRIMARY KEY, owner text NOT NULL, balance int NOT NULL);
CREATE TABLE products  (id int PRIMARY KEY, name text NOT NULL, stock int NOT NULL CHECK (stock >= 0));
CREATE TABLE doctors   (id int PRIMARY KEY, name text NOT NULL, on_call boolean NOT NULL);
CREATE TABLE customers (id int PRIMARY KEY, name text NOT NULL, city text NOT NULL);
INSERT INTO accounts  VALUES (1, 'Ana', 100), (2, 'Ben', 50);
INSERT INTO products  VALUES (10, 'Keyboard', 1), (11, 'Mouse', 5);
INSERT INTO doctors   VALUES (1, 'Ana', true), (2, 'Ben', true);
INSERT INTO customers VALUES (1, 'Ana', 'Lisbon'), (2, 'Ben', 'Austin');
"""
TABLES = {"accounts": "id", "products": "id", "doctors": "id", "customers": "id"}

# Statement kinds a lab accepts (it is a transaction lab, not a general SQL console).
ALLOWED = re.compile(
    r"^(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE|SELECT|UPDATE|INSERT|DELETE|"
    r"SET\s+TRANSACTION|SHOW|LOCK|WITH|TABLE|VALUES)\b",
    re.I,
)
DENIED = re.compile(r"\b(set_config|dblink\w*|lo_\w+|pg_read\w*|pg_write\w*|pg_ls\w*|pg_terminate\w*|pg_cancel\w*)\s*\(", re.I)
TX_END = re.compile(r"^(COMMIT|END|ROLLBACK|ABORT)\s*$", re.I)
BEGIN_RE = re.compile(r"^(BEGIN|START\s+TRANSACTION)\b", re.I)
LEVEL_RE = re.compile(r"ISOLATION\s+LEVEL\s+(READ\s+COMMITTED|READ\s+UNCOMMITTED|REPEATABLE\s+READ|SERIALIZABLE)", re.I)
SELECT_RE = re.compile(
    r"^SELECT\s+(?P<list>.+?)\s+FROM\s+(?P<table>\w+)"
    r"(?P<rest>(?:\s+WHERE\s+.+?)?(?:\s+ORDER\s+BY\s+.+?)?(?:\s+LIMIT\s+\d+)?"
    r"(?P<lock>\s+FOR\s+(?:NO\s+KEY\s+)?(?:UPDATE|SHARE)(?:\s+NOWAIT|\s+SKIP\s+LOCKED)?)?)$",
    re.I | re.S,
)
AGG_RE = re.compile(r"\b(count|sum|min|max|avg|bool_and|bool_or|every|array_agg|string_agg)\s*\(", re.I)
WRITE_RE = re.compile(r"^(?:(?P<upd>UPDATE)\s+(?P<t1>\w+)\s+SET|(?P<del>DELETE)\s+FROM\s+(?P<t2>\w+)|(?P<ins>INSERT)\s+INTO\s+(?P<t3>\w+))\b", re.I)


# ---------------------------------------------------------------- models
class RunBody(BaseModel):
    tx: Tx
    stmt: str


class MatrixBody(BaseModel):
    level: str | None = None     # run one level only (e.g. "REPEATABLE READ")
    anomaly: str | None = None   # run one anomaly only (e.g. "Lost update")


# ---------------------------------------------------------------- helpers
def fmt(v: Any) -> str:
    if v is True:
        return "true"
    if v is False:
        return "false"
    if v is None:
        return "null"
    return str(v)


def jsonable(v: Any) -> Any:
    if isinstance(v, Decimal):
        return int(v) if v == v.to_integral_value() else float(v)
    if isinstance(v, (int, float, str, bool)) or v is None:
        return v
    if isinstance(v, (list, tuple)):
        return [jsonable(x) for x in v]
    return str(v)


def split_statements(stmt: str) -> str:
    """Strip a trailing ';' and reject more than one statement."""
    s = stmt.strip()
    while s.endswith(";"):
        s = s[:-1].rstrip()
    in_q = False
    for ch in s:
        if ch == "'":
            in_q = not in_q
        elif ch == ";" and not in_q:
            raise ValueError("Run one statement at a time.")
    return s


@dataclass
class Plan:
    """How to run a statement and read back what it touched."""
    sql: str
    table: str | None = None
    kind: str | None = None          # read | lock | update | write | delete
    helper: str | None = None        # "__pk" (one key per row) or "__pks" (array of keys)
    hide_result: bool = False        # RETURNING id we added ourselves


def plan_for(stmt: str) -> Plan:
    m = SELECT_RE.match(stmt)
    if m and m["table"].lower() in TABLES:
        t = m["table"].lower()
        pk = TABLES[t]
        kind = "lock" if m["lock"] else "read"
        lst = m["list"]
        if AGG_RE.search(lst):
            if m["lock"]:  # Postgres rejects FOR UPDATE with aggregates; let it say so
                return Plan(stmt)
            return Plan(f"SELECT {lst}, array_agg({pk}) AS __pks FROM {m['table']}{m['rest']}", t, kind, "__pks")
        return Plan(f"SELECT {pk} AS __pk, {lst} FROM {m['table']}{m['rest']}", t, kind, "__pk")
    m = WRITE_RE.match(stmt)
    if m:
        t = (m["t1"] or m["t2"] or m["t3"]).lower()
        kind = "update" if m["upd"] else "delete" if m["del"] else "write"
        if t in TABLES:
            if re.search(r"\bRETURNING\b", stmt, re.I):
                return Plan(stmt, t, kind)
            return Plan(f"{stmt} RETURNING {TABLES[t]} AS __pk", t, kind, "__pk", hide_result=True)
    return Plan(stmt)


# ---------------------------------------------------------------- monitor connection
class Monitor:
    """One shared autocommit superuser connection for watching labs (never blocks on row locks)."""

    def __init__(self) -> None:
        self.conn: psycopg.AsyncConnection | None = None
        self.lock = asyncio.Lock()
        self.rowlocks = False
        self.role = False

    async def get(self) -> psycopg.AsyncConnection:
        if self.conn is None or self.conn.closed:
            self.conn = await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True)
            await self.conn.execute("SET lock_timeout = '500ms'; SET statement_timeout = '5s'")
            try:
                await self.conn.execute("CREATE EXTENSION IF NOT EXISTS pgrowlocks")
                self.rowlocks = True
            except psycopg.Error:
                self.rowlocks = False
            try:
                await self.conn.execute(
                    f"DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '{LAB_ROLE}') "
                    f"THEN CREATE ROLE {LAB_ROLE} NOLOGIN; END IF; END $$"
                )
                self.role = True
            except psycopg.Error:
                self.role = False
            await self._drop_orphans()
        return self.conn

    async def _drop_orphans(self) -> None:
        """Lab schemas left by a previous server process more than a day ago."""
        try:
            rows = await (await self.conn.execute(
                "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'lab\\_%' "
                "AND obj_description(oid, 'pg_namespace') ~ '^dbsandbox lab [0-9]+$' "
                "AND split_part(obj_description(oid, 'pg_namespace'), ' ', 3)::bigint < extract(epoch FROM now()) - 86400"
            )).fetchall()
            for (n,) in rows:
                await self.conn.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(n)))
        except psycopg.Error:
            pass

    async def q(self, query, params=None) -> list[tuple]:
        return (await self.qc(query, params))[1]

    async def qc(self, query, params=None) -> tuple[list[str], list[tuple]]:
        """Run a query on the monitor connection; returns (column names, rows)."""
        async with self.lock:
            conn = await self.get()
            try:
                cur = await conn.execute(query, params)
                if not cur.description:
                    return [], []
                return [d.name for d in cur.description], await cur.fetchall()
            except psycopg.OperationalError:
                self.conn = None
                raise


MON = Monitor()


# ---------------------------------------------------------------- lab objects
@dataclass
class Run:
    tx: str
    stmt: str
    plan: Plan
    task: asyncio.Task
    started: float
    state: str = "running"            # running | waiting | done
    logged: asyncio.Event = field(default_factory=asyncio.Event)
    notices: list[str] = field(default_factory=list)
    result: dict | None = None


@dataclass
class TxSide:
    name: str
    conn: psycopg.AsyncConnection
    pid: int
    level: str = "READ COMMITTED"
    default_level: str = "READ COMMITTED"
    last_end: str = "idle"            # idle | committed | aborted
    xid: int | None = None
    error: str | None = None
    run: Run | None = None
    held: dict[tuple[str, Any], str] = field(default_factory=dict)   # (table, key) -> kind
    wait: dict | None = None          # blocker info while waiting


class Lab:
    def __init__(self, lab_id: str, internal: bool = False) -> None:
        self.id = lab_id
        self.schema = f"lab_{lab_id}"
        self.internal = internal
        self.tx: dict[str, TxSide] = {}
        self.log: list[dict] = []
        self.created = time.time()
        self.touched = time.monotonic()
        self.resumers: set[asyncio.Task] = set()

    # ---- lifecycle
    async def seed(self) -> None:
        sch = sql.Identifier(self.schema)
        async with MON.lock:
            conn = await MON.get()
            async with conn.transaction():
                await conn.execute("SET LOCAL lock_timeout = '5s'")
                await conn.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sch))
                await conn.execute(sql.SQL("CREATE SCHEMA {}").format(sch))
                await conn.execute(sql.SQL("COMMENT ON SCHEMA {} IS {}").format(sch, sql.Literal(f"dbsandbox lab {int(self.created)}")))
                await conn.execute(sql.SQL("SET LOCAL search_path = {}").format(sch))
                await conn.execute(SEED_SQL)
                if MON.role:
                    role = sql.Identifier(LAB_ROLE)
                    await conn.execute(sql.SQL("GRANT USAGE ON SCHEMA {} TO {}").format(sch, role))
                    await conn.execute(sql.SQL("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA {} TO {}").format(sch, role))

    async def open(self) -> None:
        await self.seed()
        for name in ("T1", "T2"):
            self.tx[name] = await self._connect(name)

    async def _connect(self, name: str) -> TxSide:
        conn = await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True, application_name=f"dbsandbox {self.schema} {name}")
        await conn.execute(sql.SQL("SET search_path = {}").format(sql.Identifier(self.schema)))
        await conn.execute(f"SET statement_timeout = '{STATEMENT_TIMEOUT}'")
        try:
            await conn.execute(f"SET deadlock_timeout = '{DEADLOCK_TIMEOUT}'")  # superuser-only; fine to skip
        except psycopg.Error:
            pass
        if MON.role:
            await conn.execute(sql.SQL("SET ROLE {}").format(sql.Identifier(LAB_ROLE)))
        side = TxSide(name=name, conn=conn, pid=conn.info.backend_pid)
        conn.add_notice_handler(lambda d, s=side: s.run and s.run.notices.append(f"{d.severity}: {d.message_primary}"))
        return side

    async def close(self, drop: bool = True) -> None:
        for t in list(self.resumers):
            t.cancel()
        pids = [s.pid for s in self.tx.values()]
        if pids:
            try:
                await MON.q("SELECT pg_terminate_backend(p) FROM unnest(%s::int[]) p", (pids,))
            except psycopg.Error:
                pass
        for s in self.tx.values():
            if s.run and not s.run.task.done():
                s.run.task.cancel()
            try:
                await s.conn.close()
            except Exception:
                pass
        self.tx = {}
        if drop:
            try:
                async with MON.lock:
                    conn = await MON.get()
                    async with conn.transaction():
                        await conn.execute("SET LOCAL lock_timeout = '5s'")
                        await conn.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(self.schema)))
            except psycopg.Error:
                pass

    async def reset(self) -> None:
        await self.close(drop=False)
        self.log = []
        await self.open()

    # ---- running statements
    def other(self, name: str) -> TxSide:
        return self.tx["T2" if name == "T1" else "T1"]

    def names(self) -> dict[int, str]:
        return {s.pid: s.name for s in self.tx.values()}

    async def run(self, name: str, stmt: str) -> dict:
        self.touched = time.monotonic()
        side = self.tx[name]
        base = {"tx": name, "stmt": stmt}
        if side.run and side.run.state != "done":
            return self._push({**base, "status": "error", "message": f"{name} is blocked. It continues when the lock is released."})
        try:
            clean = split_statements(stmt)
            if not ALLOWED.match(clean):
                raise ValueError("The lab runs BEGIN, SELECT … [FOR UPDATE], UPDATE, INSERT, DELETE, SET TRANSACTION, COMMIT and ROLLBACK.")
            if DENIED.search(clean):
                raise ValueError("That function is not available in the lab.")
        except ValueError as e:
            return self._push({**base, "status": "error", "message": f"ERROR: {e}"})

        plan = plan_for(clean)
        was_idle = side.conn.info.transaction_status == TransactionStatus.IDLE
        if TX_END.match(clean):
            await self._refresh_xids()
        loop = asyncio.get_running_loop()
        run = Run(tx=name, stmt=stmt, plan=plan, task=None, started=loop.time())  # type: ignore[arg-type]
        side.run = run
        run.task = asyncio.create_task(self._execute(side, run))

        done, _ = await asyncio.wait({run.task}, timeout=WAIT_REPORT_S)
        if not done:
            info = await self._wait_info(side)
            other = self.other(name)
            # In a lock cycle Postgres resolves it within deadlock_timeout: wait for the verdict.
            if info and other.pid in info["pids"] and other.run and other.run.state == "waiting":
                done, _ = await asyncio.wait({run.task}, timeout=2.0)
            if not done:
                run.state = "waiting"
                side.wait = info
                blocker = (info or {}).get("tx") or "another transaction"
                what = (info or {}).get("what") or "a lock"
                out = {**base, "status": "waiting", "message": f"waiting for {blocker} to release the lock on {what}"}
                if info and info.get("key") is not None:
                    out["touched"] = [{"table": info["table"], "keys": [info["key"]], "kind": "lock"}]
                if info:
                    out["lock"] = info
                self._push(out)
                run.logged.set()
                t = asyncio.create_task(self._resume(side, run, was_idle))
                self.resumers.add(t)
                t.add_done_callback(self.resumers.discard)
                return out

        out = self._finish(side, run, was_idle, resumed=False)
        run.logged.set()
        # A finished transaction releases its locks: let a waiter on the other side report first.
        other = self.other(name)
        if other.run and other.run.state == "waiting" and (TX_END.match(clean) or out["status"] == "error"):
            try:
                await asyncio.wait_for(self._logged_after(other.run), timeout=1.5)
            except asyncio.TimeoutError:
                pass
        return out

    @staticmethod
    async def _logged_after(run: Run) -> None:
        while run.state != "done":
            await asyncio.sleep(0.005)

    async def _resume(self, side: TxSide, run: Run, was_idle: bool) -> None:
        await asyncio.wait({run.task})
        other = self.other(side.name)
        if other.run and other.run.state == "running" and not other.run.logged.is_set():
            try:
                await asyncio.wait_for(other.run.logged.wait(), timeout=2.0)
            except asyncio.TimeoutError:
                pass
        side.wait = None
        self._finish(side, run, was_idle, resumed=True)

    async def _execute(self, side: TxSide, run: Run) -> None:
        loop = asyncio.get_running_loop()
        res: dict[str, Any] = {}
        try:
            async with side.conn.cursor() as cur:
                await cur.execute(run.plan.sql, prepare=False)
                res["status"] = cur.statusmessage or ""
                if cur.description:
                    res["columns"] = [d.name for d in cur.description]
                    res["rows"] = await cur.fetchmany(MAX_ROWS)
        except psycopg.Error as e:
            res["error"] = self._error_text(e)
        except Exception as e:  # connection closed by reset, etc.
            res["error"] = f"ERROR: {e}"
        res["ms"] = round((loop.time() - run.started) * 1000, 2)
        run.result = res

    def _error_text(self, e: psycopg.Error) -> str:
        d = e.diag
        msg = d.message_primary or str(e).strip()
        if e.sqlstate == "40P01" and d.message_detail:  # deadlock: name the processes T1/T2
            detail = d.message_detail
            for pid, n in self.names().items():
                detail = re.sub(rf"\bprocess {pid}\b", f"process {pid} ({n})", detail, flags=re.I)
            detail = " ".join(line.strip() for line in detail.splitlines())
            msg = f"{msg}. {detail}"
        elif d.message_hint:
            msg = f"{msg}. {d.message_hint}"
        return f"ERROR: {msg}"

    def _finish(self, side: TxSide, run: Run, was_idle: bool, resumed: bool) -> dict:
        res = run.result or {"error": "ERROR: the statement did not finish"}
        plan = run.plan
        out: dict[str, Any] = {"tx": side.name, "stmt": run.stmt, "ms": res.get("ms")}
        ts = side.conn.info.transaction_status
        clean = split_statements(run.stmt)

        if "error" in res:
            out["status"] = "error"
            out["message"] = res["error"]
            if ts == TransactionStatus.INERROR:
                side.error = res["error"]
            elif ts == TransactionStatus.IDLE and not was_idle:
                side.last_end = "aborted"
        else:
            out["status"] = "resumed" if resumed else "ok"
            out.update(self._ok_message(side, run, res, clean, was_idle, ts))
            if resumed:
                out["message"] = "lock granted, continued: " + out["message"]

        # Track keys this transaction holds (fallback for pgrowlocks; inserts are only known here).
        if ts in (TransactionStatus.IDLE, TransactionStatus.INERROR, TransactionStatus.UNKNOWN):
            side.held.clear()
        elif out["status"] != "error":
            for t in out.get("touched", []):
                if t["kind"] != "read":
                    for k in t["keys"]:
                        side.held[(t["table"], k)] = t["kind"]
        if run.notices:
            out["notices"] = list(run.notices)
            if out["status"] != "error" and any(n.startswith("WARNING") for n in run.notices):
                out["message"] += " · " + "; ".join(n for n in run.notices if n.startswith("WARNING"))
        run.state = "done"
        return self._push(out)

    def _ok_message(self, side: TxSide, run: Run, res: dict, clean: str, was_idle: bool, ts) -> dict:
        status = res.get("status", "")
        up = clean.upper()
        if BEGIN_RE.match(clean):
            if not was_idle:
                return {"message": status}  # Postgres adds the WARNING as a notice
            lv = LEVEL_RE.search(clean)
            side.level = re.sub(r"\s+", " ", lv[1].upper()) if lv else side.default_level
            if side.level == "READ UNCOMMITTED":
                side.level = "READ COMMITTED"  # Postgres runs READ UNCOMMITTED as READ COMMITTED
            side.error, side.xid, side.last_end = None, None, "idle"
            return {"message": f"BEGIN · {side.level.lower()}"}
        if up.startswith("SET TRANSACTION"):
            lv = LEVEL_RE.search(clean)
            if lv:
                side.level = re.sub(r"\s+", " ", lv[1].upper())
            return {"message": status}
        if TX_END.match(clean):
            if status == "COMMIT":
                side.last_end = "committed"
                side.error = None
                return {"message": f"COMMIT · xid {side.xid} is now visible to new snapshots" if side.xid else "COMMIT"}
            failed = side.error is not None
            side.last_end = "aborted" if (failed or not was_idle) else side.last_end
            side.error = None
            if up.startswith(("COMMIT", "END")):
                return {"message": "ROLLBACK (the transaction had already failed)"}
            return {"message": "ROLLBACK (the transaction had already been cancelled)" if failed else "ROLLBACK"}

        out: dict[str, Any] = {}
        cols: list[str] = res.get("columns") or []
        rows: list[tuple] = res.get("rows") or []
        keys: list[Any] = []
        if plan_helper := run.plan.helper:
            if plan_helper in cols:
                i = cols.index(plan_helper)
                for r in rows:
                    v = r[i]
                    keys.extend(v or []) if plan_helper == "__pks" else keys.append(v)
                cols_keep = [j for j, c in enumerate(cols) if c != plan_helper]
                cols = [cols[j] for j in cols_keep]
                rows = [tuple(r[j] for j in cols_keep) for r in rows]
        elif run.plan.table and "id" in cols:
            keys = [r[cols.index("id")] for r in rows]
        if run.plan.table:
            out["touched"] = [{"table": run.plan.table, "keys": jsonable(keys), "kind": run.plan.kind}]

        if run.plan.hide_result or not cols:
            msg = status
        else:
            out["columns"] = cols
            out["rows"] = [[jsonable(v) for v in r] for r in rows]
            if not rows:
                msg = "(0 rows)"
            else:
                msg = " | ".join(", ".join(f"{c} = {fmt(v)}" for c, v in zip(cols, r)) for r in rows)
        if was_idle and ts == TransactionStatus.IDLE and run.plan.table:
            msg += " · autocommit"
            side.last_end = "committed"
        out["message"] = msg
        return out

    def _push(self, out: dict) -> dict:
        self.log.append(out)
        return out

    # ---- reading Postgres's view of the lab
    async def _refresh_xids(self) -> None:
        pids = [s.pid for s in self.tx.values()]
        try:
            rows = await MON.q("SELECT pid, backend_xid::text FROM pg_stat_activity WHERE pid = ANY(%s::int[])", (pids,))
        except psycopg.Error:
            return
        by_pid = {p: x for p, x in rows}
        for s in self.tx.values():
            x = by_pid.get(s.pid)
            if x is not None:
                s.xid = int(x)

    async def _key_for_ctid(self, table: str, page: int, tup: int) -> Any:
        try:
            r = await MON.q(
                sql.SQL("SELECT {} FROM {}.{} WHERE ctid = %s::tid").format(
                    sql.Identifier(TABLES.get(table, "id")), sql.Identifier(self.schema), sql.Identifier(table)),
                (f"({page},{tup})",),
            )
            return jsonable(r[0][0]) if r else None
        except psycopg.Error:
            return None

    async def _wait_info(self, side: TxSide) -> dict | None:
        """Who blocks this transaction and on which lock, from pg_blocking_pids() and pg_locks."""
        try:
            rows = await MON.q(
                "SELECT pg_blocking_pids(%s::int), l.locktype, l.mode, l.granted, l.relation::regclass::text, "
                "l.page, l.tuple, l.transactionid::text "
                "FROM (SELECT 1) one LEFT JOIN pg_locks l ON l.pid = %s::int AND (NOT l.granted OR l.locktype = 'tuple')",
                (side.pid, side.pid),
            )
            xids = dict(await MON.q("SELECT backend_xid::text, pid FROM pg_stat_activity WHERE pid = ANY(%s::int[]) AND backend_xid IS NOT NULL",
                                    ([s.pid for s in self.tx.values()],)))
        except psycopg.Error:
            return None
        if not rows:
            return None
        pids = list(rows[0][0] or [])
        if not pids:
            return None
        names = self.names()
        info: dict[str, Any] = {"pids": pids, "tx": next((names[p] for p in pids if p in names), None), "locks": []}
        for _, locktype, mode, granted, rel, page, tup, xid in rows:
            if locktype is None:
                continue
            info["locks"].append({"locktype": locktype, "mode": mode, "granted": granted, "relation": rel,
                                  "page": page, "tuple": tup, "transactionid": xid})
            if locktype == "tuple" and rel:
                table = rel.split(".")[-1].strip('"')
                info.update(table=table, ctid=f"({page},{tup})", key=await self._key_for_ctid(table, page, tup))
            if locktype == "transactionid" and not granted:
                info["waitsForXid"] = xid
                info["mode"] = mode
                if xid in xids and info["tx"] is None:
                    info["tx"] = names.get(xids[xid])
        if info.get("key") is not None:
            info["what"] = f"{info['table']}:{info['key']}"
        elif info.get("waitsForXid"):
            info["what"] = f"transaction {info['waitsForXid']}"
        elif info["locks"]:
            l0 = info["locks"][0]
            info["what"] = f"{l0['relation'] or l0['locktype']} ({l0['mode']})"
        return info

    async def row_locks(self) -> list[dict]:
        names = self.names()
        out: dict[tuple[str, Any], dict] = {}
        if MON.rowlocks:
            for t, pk in TABLES.items():
                try:
                    rows = await MON.q(
                        sql.SQL("SELECT t.{pk}, l.modes, l.pids, l.locked_row::text FROM pgrowlocks({reg}) l "
                                "JOIN {sch}.{t} t ON t.ctid = l.locked_row").format(
                            pk=sql.Identifier(pk), reg=sql.Literal(f"{self.schema}.{t}"),
                            sch=sql.Identifier(self.schema), t=sql.Identifier(t)),
                    )
                except psycopg.Error:
                    continue
                for key, modes, pids, ctid in rows:
                    holders = [names[p] for p in (pids or []) if p in names]
                    for h in holders or [None]:
                        out[(t, jsonable(key), h)] = {"table": t, "key": jsonable(key), "tx": h, "mode": ", ".join(modes or []),
                                                     "ctid": ctid, "source": "pgrowlocks"}
        for s in self.tx.values():
            for (t, key), kind in s.held.items():
                if MON.rowlocks and kind != "write":
                    continue  # pgrowlocks already reports existing rows; only new rows need tracking
                out.setdefault((t, key, s.name), {"table": t, "key": key, "tx": s.name, "mode": kind, "source": "tracked"})
        return sorted(out.values(), key=lambda r: (r["table"], str(r["key"]), r["tx"] or ""))

    async def committed(self) -> list[dict]:
        tables = []
        for t, pk in TABLES.items():
            try:
                names, cur_rows = await MON.qc(sql.SQL("SELECT * FROM {}.{} ORDER BY {}").format(
                    sql.Identifier(self.schema), sql.Identifier(t), sql.Identifier(pk)))
            except psycopg.Error:
                continue
            tables.append({"name": t, "pk": pk, "columns": names,
                           "rows": [{c: jsonable(v) for c, v in zip(names, r)} for r in cur_rows]})
        return tables

    async def state(self) -> dict:
        self.touched = time.monotonic()
        await self._refresh_xids()
        txs = {}
        for s in self.tx.values():
            ts = s.conn.info.transaction_status
            wait = None
            if s.run and s.run.state != "done":
                wait = s.wait
                status = "waiting" if s.run.state == "waiting" else "active"
            elif ts == TransactionStatus.INTRANS:
                status = "active"
            elif ts == TransactionStatus.INERROR:
                status = "aborted"
            else:
                status = s.last_end
            txs[s.name] = {
                "name": s.name, "status": status, "xid": s.xid, "level": s.level, "pid": s.pid,
                "pending": s.run.stmt if s.run and s.run.state == "waiting" else None,
                "waitingOn": (wait or {}).get("tx") if status == "waiting" else None,
                "wait": wait if status == "waiting" else None,
                "error": s.error,
            }
        return {
            "id": self.id, "schema": self.schema, "tx": txs, "log": self.log,
            "tables": await self.committed(), "locks": await self.row_locks(),
            "expiresInS": IDLE_EXPIRY_S,
        }


# ---------------------------------------------------------------- registry + expiry
LABS: dict[str, Lab] = {}
_sweeper: asyncio.Task | None = None


async def _expire() -> None:
    now = time.monotonic()
    for lab in [l for l in LABS.values() if now - l.touched > IDLE_EXPIRY_S]:
        LABS.pop(lab.id, None)
        await lab.close()


async def _sweep_forever() -> None:
    while True:
        await asyncio.sleep(30)
        try:
            await _expire()
        except Exception:
            pass


def _ensure_sweeper() -> None:
    global _sweeper
    if _sweeper is None or _sweeper.done():
        _sweeper = asyncio.create_task(_sweep_forever())


async def new_lab(internal: bool = False) -> Lab:
    lab = Lab(secrets.token_hex(4), internal=internal)
    try:
        await lab.open()
    except Exception:
        await lab.close()
        raise
    return lab


def lab_or_404(lab_id: str) -> Lab:
    lab = LABS.get(lab_id)
    if not lab:
        raise HTTPException(404, f"lab {lab_id} does not exist or has expired")
    return lab


# ---------------------------------------------------------------- endpoints
@router.post("/labs")
async def create_lab():
    _ensure_sweeper()
    await _expire()
    if len(LABS) >= MAX_LABS:
        raise HTTPException(429, f"at most {MAX_LABS} labs can be open; delete one or wait for an idle one to expire")
    try:
        lab = await new_lab()
    except psycopg.Error as e:
        raise HTTPException(503, f"PostgreSQL is not reachable: {e}")
    LABS[lab.id] = lab
    return {"id": lab.id, **(await lab.state())}


@router.get("/labs/{lab_id}")
async def get_lab(lab_id: str):
    return await lab_or_404(lab_id).state()


@router.post("/labs/{lab_id}/run")
async def run_stmt(lab_id: str, body: RunBody):
    lab = lab_or_404(lab_id)
    step = await lab.run(body.tx, body.stmt)
    return {"step": step, "state": await lab.state()}


@router.post("/labs/{lab_id}/reset")
async def reset_lab(lab_id: str):
    lab = lab_or_404(lab_id)
    await lab.reset()
    return await lab.state()


@router.delete("/labs/{lab_id}")
async def delete_lab(lab_id: str):
    lab = LABS.pop(lab_id, None)
    if not lab:
        raise HTTPException(404, f"lab {lab_id} does not exist or has expired")
    await lab.close()
    return {"deleted": lab_id}


# ---------------------------------------------------------------- isolation matrix
# The five scripts from frontend/src/screens/Isolation.tsx.
def _msgs(log: list[dict], tx: str, prefix: str) -> list[str]:
    return [l["message"] for l in log if l["tx"] == tx and l["stmt"].upper().startswith(prefix) and l["status"] in ("ok", "resumed")]


def _changed(log: list[dict]) -> bool:
    m = _msgs(log, "T1", "SELECT")
    return len(m) == 2 and m[0] != m[1]


def _two_commits(log: list[dict]) -> bool:
    return sum(1 for l in log if l["stmt"] == "COMMIT" and l["status"] in ("ok", "resumed")
               and re.sub(r"^lock granted, continued: ", "", l["message"]).startswith("COMMIT")) == 2


ANOMALIES: list[dict] = [
    {"name": "Dirty read", "what": "Reading another transaction’s uncommitted change.",
     "steps": [("T1", "BEGIN"), ("T1", "UPDATE accounts SET balance = 0 WHERE id = 1"), ("T2", "BEGIN"),
               ("T2", "SELECT balance FROM accounts WHERE id = 1"), ("T1", "ROLLBACK"), ("T2", "COMMIT")],
     "happened": lambda log: any("balance = 0" in m for m in _msgs(log, "T2", "SELECT"))},
    {"name": "Non-repeatable read", "what": "Reading the same row twice and getting different values.",
     "steps": [("T1", "BEGIN"), ("T1", "SELECT balance FROM accounts WHERE id = 1"), ("T2", "BEGIN"),
               ("T2", "UPDATE accounts SET balance = 50 WHERE id = 1"), ("T2", "COMMIT"),
               ("T1", "SELECT balance FROM accounts WHERE id = 1"), ("T1", "COMMIT")],
     "happened": _changed},
    {"name": "Phantom read", "what": "Running the same query twice and seeing new rows appear.",
     "steps": [("T1", "BEGIN"), ("T1", "SELECT count(*) FROM customers WHERE city = 'Austin'"), ("T2", "BEGIN"),
               ("T2", "INSERT INTO customers (id, name, city) VALUES (3, 'Dee', 'Austin')"), ("T2", "COMMIT"),
               ("T1", "SELECT count(*) FROM customers WHERE city = 'Austin'"), ("T1", "COMMIT")],
     "happened": _changed},
    {"name": "Lost update", "what": "Two read-modify-write cycles where one overwrites the other.",
     "steps": [("T1", "BEGIN"), ("T2", "BEGIN"), ("T1", "SELECT stock FROM products WHERE id = 11"),
               ("T2", "SELECT stock FROM products WHERE id = 11"), ("T1", "UPDATE products SET stock = 4 WHERE id = 11"),
               ("T1", "COMMIT"), ("T2", "UPDATE products SET stock = 4 WHERE id = 11"), ("T2", "COMMIT")],
     "happened": _two_commits},
    {"name": "Write skew", "what": "Two transactions each check a rule, then change different rows and break it together.",
     "steps": [("T1", "BEGIN"), ("T2", "BEGIN"), ("T1", "SELECT count(*) FROM doctors WHERE on_call = true"),
               ("T2", "SELECT count(*) FROM doctors WHERE on_call = true"), ("T1", "UPDATE doctors SET on_call = false WHERE id = 1"),
               ("T2", "UPDATE doctors SET on_call = false WHERE id = 2"), ("T1", "COMMIT"), ("T2", "COMMIT")],
     "happened": _two_commits},
]


async def run_case(level: str, anomaly: dict) -> dict:
    lab = await new_lab(internal=True)
    try:
        for tx, s in anomaly["steps"]:
            await lab.run(tx, f"BEGIN ISOLATION LEVEL {level}" if s == "BEGIN" else s)
        # let any waiter finish
        for side in lab.tx.values():
            if side.run and side.run.state != "done":
                try:
                    await asyncio.wait_for(lab._logged_after(side.run), timeout=3.0)
                except asyncio.TimeoutError:
                    pass
        log = list(lab.log)
    finally:
        await lab.close()
    return {"level": level, "anomaly": anomaly["name"], "allowed": bool(anomaly["happened"](log)), "log": log}


@router.post("/isolation-matrix")
async def isolation_matrix(body: MatrixBody | None = None):
    body = body or MatrixBody()
    levels = [l for l in LEVELS if not body.level or l == body.level.upper()]
    anomalies = [a for a in ANOMALIES if not body.anomaly or a["name"].lower() == body.anomaly.lower()]
    if not levels or not anomalies:
        raise HTTPException(400, f"unknown level or anomaly; levels: {LEVELS}, anomalies: {[a['name'] for a in ANOMALIES]}")
    try:
        cells = [await run_case(lv, a) for lv in levels for a in anomalies]
    except psycopg.OperationalError as e:
        raise HTTPException(503, f"PostgreSQL is not reachable: {e}")
    matrix = {lv: {c["anomaly"]: ("allowed" if c["allowed"] else "prevented") for c in cells if c["level"] == lv} for lv in levels}
    return {
        "levels": levels,
        "anomalies": [{"name": a["name"], "what": a["what"], "steps": [list(s) for s in a["steps"]]} for a in anomalies],
        "matrix": matrix,
        "cells": cells,
    }
