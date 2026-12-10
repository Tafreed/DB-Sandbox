"""Change Data Capture (CDC) lab backed by a real PostgreSQL logical replication slot (`test_decoding`),
plus a real Redis Stream topic (`sb:cdc:stream`) and MongoDB read model (`sb_cdc_sink.read_model`) in Level 2.
"""
from __future__ import annotations

import asyncio
import json
import re
import time
from typing import Any, Literal

import psycopg
import redis.asyncio as aioredis
from fastapi import APIRouter, HTTPException
from motor.motor_asyncio import AsyncIOMotorClient
from pydantic import BaseModel

from . import config
from .adapters.postgres import INTERNAL_CHANGE_TABLE, adapter as pg_adapter
from .contract import Error as ContractError

router = APIRouter(prefix="/api/cdc", tags=["cdc"])

SLOT_NAME = "dbsandbox_cdc"
SANDBOX = "default"
SCHEMA = f"sb_{SANDBOX}"
REDIS_STREAM = "sb:cdc:stream"
MONGO_DB = "sb_cdc_sink"
MONGO_COLL = "read_model"


class CdcRunBody(BaseModel):
    sql: str
    rollback: bool = False


class CdcPollBody(BaseModel):
    mode: Literal["native", "debezium"] = "native"
    connectorRunning: bool = True
    consumerRunning: bool = True
    replay: bool = False


_DECODE_RE = re.compile(
    r"^table\s+(?P<schema>\w+)\.(?P<table>\w+):\s+(?P<op>INSERT|UPDATE|DELETE):\s*(?P<rest>.*)$"
)
_COL_RE = re.compile(
    r"(?P<name>[a-zA-Z_]\w*)\[(?P<type>[^\]]+)\]:(?P<val>'(?:''|[^'])*'|null|-?\d+(?:\.\d+)?|\S+)"
)


def _parse_cols(segment: str) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for m in _COL_RE.finditer(segment):
        name, ctype, raw = m.group("name"), m.group("type"), m.group("val")
        if raw == "null":
            val: Any = None
        elif raw.startswith("'") and raw.endswith("'"):
            val = raw[1:-1].replace("''", "'")
        elif "int" in ctype:
            try:
                val = int(raw)
            except ValueError:
                val = raw
        elif any(t in ctype for t in ("numeric", "float", "double", "real")):
            try:
                f = float(raw)
                val = int(f) if f.is_integer() else f
            except ValueError:
                val = raw
        elif ctype == "boolean":
            val = raw.lower() in ("true", "t")
        else:
            val = raw
        out[name] = val
    return out


def parse_test_decoding(lsn: str, xid: int | str, data: str) -> dict[str, Any] | None:
    m = _DECODE_RE.match(data.strip())
    if not m:
        return None
    tbl = m.group("table")
    if tbl == INTERNAL_CHANGE_TABLE:
        return None
    op_word = m.group("op")
    rest = m.group("rest")
    op_code = {"INSERT": "c", "UPDATE": "u", "DELETE": "d"}[op_word]
    before: dict[str, Any] | None = None
    after: dict[str, Any] | None = None

    if op_word == "INSERT":
        after = _parse_cols(rest)
    elif op_word == "DELETE":
        before = _parse_cols(rest)
    elif op_word == "UPDATE":
        if "new-tuple:" in rest and "old-key:" in rest:
            old_part, new_part = rest.split("new-tuple:", 1)
            before = _parse_cols(old_part.replace("old-key:", "", 1))
            after = _parse_cols(new_part)
        else:
            after = _parse_cols(rest)

    return {
        "lsn": lsn,
        "txId": int(xid),
        "op": op_code,
        "table": tbl,
        "before": before,
        "after": after,
        "ts_ms": int(time.time() * 1000),
    }


class CdcSession:
    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.ready = False
        self.trig_feed: list[dict[str, Any]] = []
        self.wal_feed: list[str] = []
        self.sink_log: list[str] = []
        self.last_env: dict[str, Any] | None = None
        self.delivered: list[dict[str, Any]] = []
        self.delivered_lsns: set[str] = set()
        self.topic_queue: list[dict[str, Any]] = []
        self.offset = 0
        self.native_applied: dict[str, dict[str, Any]] = {}

    async def ensure(self) -> None:
        if self.ready:
            return
        await self.reset()

    async def reset(self) -> dict[str, Any]:
        # Ensure default shop schema exists
        await pg_adapter.snapshot(SANDBOX)
        try:
            async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
                async with conn.cursor() as cur:
                    for t in ("customers", "products", "orders"):
                        try:
                            await cur.execute(f"ALTER TABLE {SCHEMA}.{t} REPLICA IDENTITY FULL")
                        except psycopg.Error:
                            pass
                    await cur.execute("SELECT 1 FROM pg_replication_slots WHERE slot_name = %s", (SLOT_NAME,))
                    if await cur.fetchone() is None:
                        await cur.execute(
                            "SELECT pg_create_logical_replication_slot(%s, 'test_decoding')",
                            (SLOT_NAME,),
                        )
                    else:
                        # Drain stale changes from previous sessions
                        await cur.execute(
                            "SELECT count(*) FROM pg_logical_slot_get_changes(%s, NULL, NULL)",
                            (SLOT_NAME,),
                        )
                    await cur.execute(f"SELECT id, name, price, stock FROM {SCHEMA}.products ORDER BY id")
                    prods = await cur.fetchall()
        except psycopg.Error as e:
            raise HTTPException(503, f"PostgreSQL logical replication unavailable: {e}")

        self.trig_feed = []
        self.wal_feed = []
        self.sink_log = []
        self.last_env = None
        self.delivered = []
        self.delivered_lsns = set()
        self.topic_queue = []
        self.offset = 0
        self.native_applied = {
            f"products:{r[0]}": {"id": r[0], "name": r[1], "price": float(r[2]), "stock": r[3]}
            for r in prods
        }

        # Seed Redis Stream & MongoDB read model if reachable
        try:
            async with aioredis.from_url(config.REDIS_URL, decode_responses=True, socket_connect_timeout=1.5) as r:
                await r.delete(REDIS_STREAM)
        except Exception:
            pass
        try:
            mc = AsyncIOMotorClient(config.MONGO_URL, serverSelectionTimeoutMS=1500)
            coll = mc[MONGO_DB][MONGO_COLL]
            await coll.delete_many({})
            if self.native_applied:
                await coll.insert_many([{"_id": k, **v} for k, v in self.native_applied.items()])
            mc.close()
        except Exception:
            pass

        self.ready = True
        return await self.state("native")

    async def _slot_info(self) -> tuple[str, int, int]:
        """Return (current_wal_lsn, slot_lag_bytes, max_order_id)."""
        async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    """
                    SELECT pg_current_wal_lsn()::text,
                           COALESCE(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)::bigint, 0)
                    FROM pg_replication_slots
                    WHERE slot_name = %s
                    """,
                    (SLOT_NAME,),
                )
                row = await cur.fetchone()
                lsn = row[0] if row else "0/0"
                lag = max(0, int(row[1])) if row else 0
                try:
                    await cur.execute(f"SELECT COALESCE(MAX(id), 100) FROM {SCHEMA}.orders")
                    max_ord = int((await cur.fetchone())[0])
                except psycopg.Error:
                    max_ord = 100
                return lsn, lag, max_ord

    async def _sink_count(self, mode: str) -> int:
        if mode == "debezium":
            try:
                mc = AsyncIOMotorClient(config.MONGO_URL, serverSelectionTimeoutMS=1200)
                cnt = await mc[MONGO_DB][MONGO_COLL].count_documents({})
                mc.close()
                return int(cnt)
            except Exception:
                pass
        return len(self.native_applied)

    async def state(self, mode: str = "native") -> dict[str, Any]:
        await self.ensure()
        lsn, slot_lag, max_order_id = await self._slot_info()
        return {
            "lsn": lsn,
            "slotLag": slot_lag,
            "topicLag": len(self.topic_queue),
            "offset": self.offset,
            "sinkCount": await self._sink_count(mode),
            "maxOrderId": max_order_id,
            "trig": self.trig_feed[:8],
            "wal": self.wal_feed[:8],
            "sinkLog": self.sink_log[:8],
            "envelope": self.last_env,
        }

    async def run_sql(self, sql_text: str, rollback: bool = False) -> dict[str, Any]:
        await self.ensure()
        if rollback:
            async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=False) as conn:
                async with conn.cursor() as cur:
                    await cur.execute(f"SET LOCAL search_path TO {SCHEMA}")
                    await cur.execute(f"DELETE FROM {SCHEMA}.{INTERNAL_CHANGE_TABLE}")
                    await cur.execute("SELECT txid_current()::text")
                    xid = (await cur.fetchone())[0]
                    await cur.execute("UPDATE products SET price = 0 WHERE id = 12")
                    await cur.execute(f"SELECT op, tbl, new_row FROM {SCHEMA}.{INTERNAL_CHANGE_TABLE} ORDER BY seq")
                    trig_rows = await cur.fetchall()
                await conn.rollback()
            for op, tbl, new_r in trig_rows:
                rid = (new_r or {}).get("id", 12) if isinstance(new_r, dict) else 12
                self.trig_feed.insert(0, {"t": f"tx {xid} · {op} {tbl} id={rid}  (rolled back)", "rb": True})
            return {"ok": True, "rolledBack": True, "state": await self.state()}

        # Execute for real via pg_adapter on `default` sandbox
        err_msg: str | None = None
        async for ev in pg_adapter.execute(SANDBOX, sql_text):
            if isinstance(ev, ContractError):
                err_msg = ev.message
        if err_msg:
            return {"ok": False, "error": err_msg, "state": await self.state()}

        # Read captured AFTER ROW trigger entries from sb_default.__dbsb_changes
        async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    f"SELECT op, tbl, old_row, new_row FROM {SCHEMA}.{INTERNAL_CHANGE_TABLE} ORDER BY seq"
                )
                rows = await cur.fetchall()
                for op, tbl, old_r, new_r in rows:
                    obj = new_r if op != "DELETE" else old_r
                    if isinstance(obj, str):
                        obj = json.loads(obj)
                    rid = obj.get("id") if isinstance(obj, dict) else "?"
                    self.trig_feed.insert(0, {"t": f"{op} {tbl} id={rid}", "rb": False})
        return {"ok": True, "changedCount": len(rows), "state": await self.state()}

    async def _apply_to_sink(self, ev: dict[str, Any], mode: str, force_dup: bool = False) -> None:
        row_obj = ev.get("after") or ev.get("before") or {}
        rid = row_obj.get("id", "?")
        key = f"{ev['table']}:{rid}"
        sig = f"{ev['lsn']}:{key}:{ev['op']}"
        already = force_dup or (sig in self.delivered_lsns)

        if ev["op"] == "d":
            self.native_applied.pop(key, None)
        elif ev.get("after"):
            self.native_applied[key] = dict(ev["after"])

        if mode == "debezium":
            try:
                mc = AsyncIOMotorClient(config.MONGO_URL, serverSelectionTimeoutMS=1200)
                coll = mc[MONGO_DB][MONGO_COLL]
                if ev["op"] == "d":
                    await coll.delete_one({"_id": key})
                elif ev.get("after"):
                    await coll.replace_one({"_id": key}, {"_id": key, **ev["after"]}, upsert=True)
                mc.close()
            except Exception:
                pass

        self.delivered_lsns.add(sig)
        if not already:
            self.delivered.append(ev)

        if already:
            self.sink_log.insert(0, f"duplicate of LSN {ev['lsn']} ignored: upsert by key {key} is idempotent")
        elif ev["op"] == "d":
            self.sink_log.insert(0, f"delete {key}, then emit tombstone ({key}, null)")
        else:
            self.sink_log.insert(0, f"upsert {key}")

        envelope: dict[str, Any] = {
            "before": ev["before"],
            "after": ev["after"],
            "source": {
                "connector": "postgresql-logical-decoding",
                "slot": SLOT_NAME,
                "schema": SCHEMA,
                "table": ev["table"],
                "txId": ev["txId"],
                "lsn": ev["lsn"],
            },
            "op": ev["op"],
            "ts_ms": ev["ts_ms"],
        }
        if mode == "debezium":
            envelope["stream"] = {"key": REDIS_STREAM, "offset": ev.get("offset", self.offset), "sink": f"mongodb://{MONGO_DB}.{MONGO_COLL}"}
        self.last_env = envelope

    async def poll(self, body: CdcPollBody) -> dict[str, Any]:
        await self.ensure()
        consumed_events: list[dict[str, Any]] = []

        if body.replay:
            recent = self.delivered[-2:]
            for d in recent:
                dup_ev = {**d, "dup": True}
                await self._apply_to_sink(dup_ev, body.mode, force_dup=True)
                consumed_events.append(dup_ev)
            return {"events": consumed_events, "state": await self.state(body.mode)}

        # Step 1: Connector reads from PostgreSQL logical replication slot if running
        if body.connectorRunning:
            async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
                async with conn.cursor() as cur:
                    await cur.execute(
                        "SELECT lsn::text, xid::text, data FROM pg_logical_slot_get_changes(%s, NULL, NULL)",
                        (SLOT_NAME,),
                    )
                    raw_changes = await cur.fetchall()
            for lsn, xid, data in raw_changes:
                parsed = parse_test_decoding(lsn, xid, data)
                if not parsed:
                    continue
                rid = (parsed.get("after") or parsed.get("before") or {}).get("id", "?")
                self.wal_feed.insert(0, f"{lsn} · tx {xid} · {parsed['op']} {parsed['table']} id={rid}")
                if body.mode == "native":
                    await self._apply_to_sink(parsed, "native")
                    consumed_events.append(parsed)
                else:
                    self.offset += 1
                    parsed["offset"] = self.offset
                    # Also append to real Redis Stream if available
                    try:
                        async with aioredis.from_url(config.REDIS_URL, decode_responses=True, socket_connect_timeout=1.0) as r:
                            await r.xadd(REDIS_STREAM, {"payload": json.dumps(parsed)}, maxlen=200)
                    except Exception:
                        pass
                    self.topic_queue.append(parsed)
                    consumed_events.append(parsed)

        # Step 2: In Level 2 mode, sink consumer drains topic_queue into MongoDB if running
        if body.mode == "debezium" and body.consumerRunning and self.topic_queue:
            queued = list(self.topic_queue)
            self.topic_queue.clear()
            for qev in queued:
                await self._apply_to_sink(qev, "debezium")

        return {"events": consumed_events, "state": await self.state(body.mode)}


_CDC = CdcSession()


@router.get("/state")
async def get_cdc_state(mode: str = "native"):
    async with _CDC.lock:
        return await _CDC.state(mode)


@router.post("/run")
async def run_cdc_sql(body: CdcRunBody):
    async with _CDC.lock:
        return await _CDC.run_sql(body.sql, body.rollback)


@router.post("/poll")
async def poll_cdc(body: CdcPollBody):
    async with _CDC.lock:
        return await _CDC.poll(body)


@router.post("/reset")
async def reset_cdc():
    async with _CDC.lock:
        return await _CDC.reset()
