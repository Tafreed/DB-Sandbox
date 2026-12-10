"""MVCC internals lab using PostgreSQL `pageinspect` on real heap page 0.

Inspects raw heap tuples (including dead, uncommitted, and rolled-back/aborted row versions
invisible to ordinary SQL) via `heap_page_items(get_raw_page(...))` + `tuple_data_split(...)`
and `pg_xact_status(...)`, while holding real `REPEATABLE READ` reader (T1) and writer (T2)
PostgreSQL sessions open.
"""
from __future__ import annotations

import asyncio
from typing import Any

import psycopg
from fastapi import APIRouter, HTTPException
from psycopg.pq import TransactionStatus
from pydantic import BaseModel

from . import config

router = APIRouter(prefix="/api/mvcc", tags=["mvcc"])

SCHEMA = "lab_mvcc"
HEAP_XMAX_LOCK_ONLY = 0x0080
HEAP_XMAX_INVALID = 0x0800
KNOWN_NAMES = {10: "Keyboard", 11: "Mouse"}


class ActBody(BaseModel):
    action: str


def _decode_int4(raw: bytes | memoryview | None) -> int:
    if not raw:
        return 0
    b = bytes(raw)
    return int.from_bytes(b[:4], "little", signed=True)


def _decode_text(raw: bytes | memoryview | None, fallback_id: int) -> str:
    if not raw:
        return KNOWN_NAMES.get(fallback_id, "")
    b = bytes(raw)
    try:
        if (b[0] & 0x01) == 0x01 and b[0] != 0x01:
            ln = b[0] >> 1
            return b[1:ln].decode("utf-8")
        if (b[0] & 0x03) == 0x00 and len(b) >= 4:
            ln = int.from_bytes(b[:4], "little") >> 2
            return b[4:ln].decode("utf-8")
    except Exception:
        pass
    return KNOWN_NAMES.get(fallback_id, "")


class MvccSession:
    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.ready = False
        self.t1: psycopg.AsyncConnection | None = None
        self.t2: psycopg.AsyncConnection | None = None
        self.t1_xid: str | None = None
        self.t2_xid: str | None = None
        self.message = "Press Update to write a new physical row version onto heap page 0."

    async def _connect_all(self) -> None:
        if self.t1 is None or self.t1.closed:
            self.t1 = await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True)
        if self.t2 is None or self.t2.closed:
            self.t2 = await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True)

    async def reset(self) -> dict[str, Any]:
        for c in (self.t1, self.t2):
            if c and not c.closed:
                try:
                    await c.execute("ROLLBACK")
                except Exception:
                    pass
                try:
                    await c.close()
                except Exception:
                    pass
        self.t1 = None
        self.t2 = None
        self.t1_xid = None
        self.t2_xid = None

        try:
            async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
                await conn.execute("CREATE EXTENSION IF NOT EXISTS pageinspect")
                await conn.execute(f"DROP SCHEMA IF EXISTS {SCHEMA} CASCADE")
                await conn.execute(f"CREATE SCHEMA {SCHEMA}")
                await conn.execute(
                    f"""
                    CREATE TABLE {SCHEMA}.products (
                        id int4 PRIMARY KEY,
                        name text NOT NULL,
                        stock int4 NOT NULL
                    )
                    """
                )
                await conn.execute(f"INSERT INTO {SCHEMA}.products VALUES (10, 'Keyboard', 1), (11, 'Mouse', 5)")
        except psycopg.Error as e:
            raise HTTPException(503, f"PostgreSQL is not reachable: {e}")

        await self._connect_all()
        self.ready = True
        self.message = "Reset lab_mvcc.products on heap page 0."
        return await self._inspect()

    async def ensure(self) -> None:
        if not self.ready:
            await self.reset()
        else:
            try:
                await self._connect_all()
                async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
                    async with conn.cursor() as cur:
                        await cur.execute(
                            "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = %s AND c.relname = 'products'",
                            (SCHEMA,),
                        )
                        if await cur.fetchone() is None:
                            await self.reset()
            except psycopg.Error:
                await self.reset()

    def _is_active(self, conn: psycopg.AsyncConnection | None) -> bool:
        return bool(conn and not conn.closed and conn.info.transaction_status == TransactionStatus.INTRANS)

    async def _inspect(self) -> dict[str, Any]:
        try:
            async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
                async with conn.cursor() as cur:
                    await cur.execute(
                        f"""
                        SELECT
                            lp,
                            lp_flags,
                            t_xmin::text,
                            t_xmax::text,
                            t_infomask,
                            t_ctid::text,
                            CASE WHEN t_xmin IS NOT NULL THEN pg_xact_status(t_xmin::text::xid8) END AS xmin_st,
                            CASE WHEN t_xmax IS NOT NULL AND t_xmax::text <> '0' THEN pg_xact_status(t_xmax::text::xid8) END AS xmax_st,
                            CASE WHEN lp_flags = 1 AND t_data IS NOT NULL
                                 THEN tuple_data_split('{SCHEMA}.products'::regclass, t_data, t_infomask, t_infomask2, t_bits)
                            END AS attrs
                        FROM heap_page_items(get_raw_page('{SCHEMA}.products', 0))
                        WHERE lp_flags <> 0
                        ORDER BY lp
                        """
                    )
                    raw_items = await cur.fetchall()
        except psycopg.Error as e:
            raise HTTPException(503, f"PostgreSQL pageinspect failed: {e}")

        versions: list[dict[str, Any]] = []
        line_pointers_used = len(raw_items)
        for lp, lp_flags, xmin, xmax, infomask, ctid, xmin_st, xmax_st, attrs in raw_items:
            if lp_flags != 1 or not attrs:
                # Redirected or LP_DEAD stub waiting for page prune
                continue
            pid = _decode_int4(attrs[0])
            pname = _decode_text(attrs[1], pid)
            pstock = _decode_int4(attrs[2])
            xmax_num = int(xmax or "0")
            lock_only = bool((infomask or 0) & HEAP_XMAX_LOCK_ONLY)
            xmax_invalid = bool((infomask or 0) & HEAP_XMAX_INVALID)

            if xmin_st == "aborted":
                tone = "aborted"
                label = "aborted (rolled back)"
            elif xmin_st == "in progress":
                tone = "pending"
                label = f"uncommitted (xid {xmin})"
            else:
                if xmax_num == 0 or lock_only or xmax_invalid or xmax_st == "aborted":
                    tone = "live"
                    label = "live"
                elif xmax_st == "in progress":
                    tone = "pending"
                    label = f"being updated by xid {xmax}"
                else:
                    tone = "dead"
                    label = "dead (awaiting VACUUM)"

            versions.append({
                "lp": lp,
                "ctid": f"(0,{lp})",
                "pointsTo": ctid,
                "xmin": int(xmin),
                "xmax": 0 if (xmax_num == 0 or lock_only) else xmax_num,
                "data": {"id": pid, "name": pname, "stock": pstock},
                "tone": tone,
                "label": label,
            })

        t1_active = self._is_active(self.t1)
        t2_active = self._is_active(self.t2)
        reader_view: list[dict[str, Any]] | None = None
        if t1_active and self.t1:
            async with self.t1.cursor() as tcur:
                await tcur.execute(f"SELECT id, name, stock FROM {SCHEMA}.products ORDER BY id")
                reader_view = [{"id": r[0], "name": r[1], "stock": r[2]} for r in await tcur.fetchall()]

        live_count = sum(1 for v in versions if v["tone"] == "live")
        dead_count = sum(1 for v in versions if v["tone"] in ("dead", "aborted"))
        return {
            "message": self.message,
            "versions": versions,
            "linePointers": line_pointers_used,
            "liveCount": live_count,
            "deadCount": dead_count,
            "t1": {"active": t1_active, "xid": self.t1_xid},
            "t2": {"active": t2_active, "xid": self.t2_xid},
            "readerView": reader_view,
        }

    async def act(self, action: str) -> dict[str, Any]:
        await self.ensure()
        assert self.t1 is not None and self.t2 is not None

        if action == "update":
            async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
                async with conn.cursor() as cur:
                    await cur.execute(
                        f"UPDATE {SCHEMA}.products SET stock = stock - 1 WHERE id = 11 RETURNING xmin::text, ctid::text, stock"
                    )
                    r = await cur.fetchone()
                    if r:
                        self.message = f"xid {r[0]} wrote a new version of Mouse at ctid {r[1]} (stock = {r[2]}). The older version was stamped with xmax = {r[0]}."
        elif action == "vacuum":
            before = await self._inspect()
            before_dead = before["deadCount"]
            async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
                await conn.execute(f"VACUUM {SCHEMA}.products")
            after = await self._inspect()
            after_dead = after["deadCount"]
            removed = max(0, before_dead - after_dead)
            self.message = (
                f"VACUUM reclaimed {removed} dead version{'' if removed == 1 else 's'}"
                + (
                    f", and kept {after_dead} version{'' if after_dead == 1 else 's'} still visible to T1's open snapshot."
                    if after_dead > 0 and self._is_active(self.t1)
                    else "."
                )
            )
            after["message"] = self.message
            return after
        elif action == "t1_open":
            if not self._is_active(self.t1):
                await self.t1.execute("BEGIN ISOLATION LEVEL REPEATABLE READ")
                async with self.t1.cursor() as cur:
                    await cur.execute("SELECT pg_current_snapshot()::text")
                    snap_str = (await cur.fetchone())[0]
                    await cur.execute(f"SELECT stock FROM {SCHEMA}.products WHERE id = 11")
                    st_val = (await cur.fetchone())[0]
                self.t1_xid = snap_str
                self.message = f"T1 opened a REPEATABLE READ snapshot ({snap_str}) seeing Mouse stock = {st_val}. Now update Mouse a few times and try VACUUM."
        elif action == "t1_close":
            if self._is_active(self.t1):
                await self.t1.execute("COMMIT")
            self.t1_xid = None
            self.message = "T1 committed and released its snapshot. Run VACUUM now to reclaim the old row versions."
        elif action == "t2_open":
            if not self._is_active(self.t2):
                await self.t2.execute("BEGIN")
                async with self.t2.cursor() as cur:
                    await cur.execute(
                        f"UPDATE {SCHEMA}.products SET stock = 0 WHERE id = 10 RETURNING xmin::text, ctid::text"
                    )
                    r = await cur.fetchone()
                    self.t2_xid = r[0] if r else None
                    self.message = f"T2 (xid {self.t2_xid}) wrote Keyboard stock = 0 at {r[1] if r else 'page 0'} without committing. Other readers still see the previous live tuple."
        elif action == "t2_commit":
            if self._is_active(self.t2):
                await self.t2.execute("COMMIT")
            self.message = f"T2 (xid {self.t2_xid}) committed. Its tuple is now live and the previous Keyboard tuple is dead."
            self.t2_xid = None
        elif action == "t2_rollback":
            if self._is_active(self.t2):
                await self.t2.execute("ROLLBACK")
            self.message = f"T2 (xid {self.t2_xid}) rolled back. Notice its aborted tuple still sits physically on heap page 0 until VACUUM cleans it up."
            self.t2_xid = None
        else:
            raise HTTPException(400, f"unknown MVCC action: {action}")

        return await self._inspect()


_SESSION = MvccSession()


@router.get("/state")
async def get_state():
    async with _SESSION.lock:
        await _SESSION.ensure()
        return await _SESSION._inspect()


@router.post("/act")
async def do_act(body: ActBody):
    async with _SESSION.lock:
        return await _SESSION.act(body.action)


@router.post("/reset")
async def do_reset():
    async with _SESSION.lock:
        return await _SESSION.reset()
