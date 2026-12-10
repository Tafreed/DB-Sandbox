"""Crash and recovery lab on real PostgreSQL WAL LSNs and real Docker container SIGKILL / restart.

Executes real uncommitted (T1) and committed (T2) transactions in `lab_crash.orders`, reads real
`pg_current_wal_insert_lsn()`, `pg_current_wal_flush_lsn()`, and `pg_control_checkpoint()`, sends
`SIGKILL` (`kill -9`) to the PostgreSQL Docker container, restarts it, and extracts PostgreSQL's
actual crash-recovery `redo starts at ... / redo done at ...` log lines.
"""
from __future__ import annotations

import asyncio
import datetime as _dt
import re
from typing import Any

import psycopg
from fastapi import APIRouter, HTTPException
from psycopg.pq import TransactionStatus
from pydantic import BaseModel

from . import config

router = APIRouter(prefix="/api/durability", tags=["durability"])

SCHEMA = "lab_crash"


class DurabilityActBody(BaseModel):
    action: str
    sync: bool = True


async def _run_cmd(*args: str) -> tuple[int, str, str]:
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    out_b, err_b = await proc.communicate()
    return (
        proc.returncode or 0,
        out_b.decode("utf-8", errors="replace").strip(),
        err_b.decode("utf-8", errors="replace").strip(),
    )


async def _pg_container() -> str:
    rc, out, _ = await _run_cmd("docker", "ps", "-a", "--filter", "publish=54320", "--format", "{{.Names}}")
    if rc == 0 and out:
        return out.splitlines()[0].strip()
    return "dbsandbox-postgres-1"


class DurabilitySession:
    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.ready = False
        self.server: str = "up"
        self.sync: bool = True
        self.t1_conn: psycopg.AsyncConnection | None = None
        self.t1_state: str = "none"  # none | active | committed | aborted
        self.t2_committed: bool = False
        self.dirty: bool = False
        self.disk_rows: list[dict[str, Any]] = []
        self.buffer_rows: list[dict[str, Any]] = []
        self.wal: list[dict[str, Any]] = []
        self.ckpt_lsn: str = "0/0"
        self.log: list[str] = []
        self.crash_ts: str | None = None

    async def _close_t1(self) -> None:
        if self.t1_conn and not self.t1_conn.closed:
            try:
                await self.t1_conn.close()
            except Exception:
                pass
        self.t1_conn = None

    async def _lsns(self, conn: psycopg.AsyncConnection) -> tuple[str, str, str]:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT pg_current_wal_insert_lsn()::text, pg_current_wal_flush_lsn()::text, "
                "(SELECT checkpoint_lsn::text FROM pg_control_checkpoint())"
            )
            r = await cur.fetchone()
            return (r[0], r[1], r[2]) if r else ("0/0", "0/0", "0/0")

    async def _lsn_le(self, conn: psycopg.AsyncConnection, a: str, b: str) -> bool:
        async with conn.cursor() as cur:
            await cur.execute("SELECT pg_wal_lsn_diff(%s::pg_lsn, %s::pg_lsn) <= 0", (a, b))
            r = await cur.fetchone()
            return bool(r and r[0])

    async def _refresh_flushed(self, conn: psycopg.AsyncConnection) -> str:
        _, flush_lsn, _ = await self._lsns(conn)
        for rec in self.wal:
            if not rec["flushed"]:
                rec["flushed"] = await self._lsn_le(conn, rec["lsn"], flush_lsn)
        return flush_lsn

    async def reset(self) -> dict[str, Any]:
        await self._close_t1()
        # If container was left down, start it first
        try:
            conn_test = await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True, connect_timeout=2)
            await conn_test.close()
        except Exception:
            cname = await _pg_container()
            await _run_cmd("docker", "start", cname)
            for _ in range(25):
                await asyncio.sleep(0.35)
                try:
                    c2 = await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True, connect_timeout=2)
                    await c2.close()
                    break
                except Exception:
                    continue

        try:
            async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
                await conn.execute(f"DROP SCHEMA IF EXISTS {SCHEMA} CASCADE")
                await conn.execute(f"CREATE SCHEMA {SCHEMA}")
                await conn.execute(f"CREATE TABLE {SCHEMA}.orders (id int PRIMARY KEY, tx text NOT NULL)")
                await conn.execute(f"INSERT INTO {SCHEMA}.orders VALUES (100, 'boot'), (101, 'boot')")
                await conn.execute("CHECKPOINT")
                _, _, ckpt = await self._lsns(conn)
        except psycopg.Error as e:
            raise HTTPException(503, f"PostgreSQL is not reachable: {e}")

        self.server = "up"
        self.sync = True
        self.t1_state = "none"
        self.t2_committed = False
        self.dirty = False
        self.ckpt_lsn = ckpt
        self.buffer_rows = [{"id": 100, "tx": "boot"}, {"id": 101, "tx": "boot"}]
        self.disk_rows = [{"id": 100, "tx": "boot"}, {"id": 101, "tx": "boot"}]
        self.wal = [{"lsn": ckpt, "tx": "-", "kind": "checkpoint", "flushed": True}]
        self.log = [f"PostgreSQL ready. Orders 100 and 101 committed and checkpointed at LSN {ckpt}."]
        self.ready = True
        return await self.state()

    async def state(self) -> dict[str, Any]:
        if not self.ready:
            return await self.reset()
        visible_ids: list[int] = []
        conn_err: str | None = None
        if self.server == "up":
            try:
                async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True, connect_timeout=2) as conn:
                    await self._refresh_flushed(conn)
                    async with conn.cursor() as cur:
                        await cur.execute(f"SELECT id FROM {SCHEMA}.orders ORDER BY id")
                        visible_ids = [r[0] for r in await cur.fetchall()]
            except Exception as e:
                self.server = "down"
                conn_err = str(e).splitlines()[0]
        else:
            conn_err = "could not connect to server: Connection refused (container stopped via SIGKILL)"

        return {
            "server": self.server,
            "sync": self.sync,
            "dirty": self.dirty,
            "t1State": self.t1_state,
            "t2Committed": self.t2_committed,
            "ckptLsn": self.ckpt_lsn,
            "buffer": self.buffer_rows if self.server == "up" else [],
            "disk": self.disk_rows,
            "wal": self.wal,
            "visibleIds": visible_ids,
            "connError": conn_err,
            "log": self.log,
        }

    async def act(self, action: str, sync: bool | None = None) -> dict[str, Any]:
        if not self.ready:
            await self.reset()

        if action == "set_sync":
            self.sync = bool(sync)
            self.log.append(f"Session setting: synchronous_commit = {'on' if self.sync else 'off'}")
            return await self.state()

        if action == "t1_insert":
            await self._close_t1()
            self.t1_conn = await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True)
            await self.t1_conn.execute("BEGIN")
            await self.t1_conn.execute(f"INSERT INTO {SCHEMA}.orders VALUES (500, 'T1')")
            ins_lsn, flush_lsn, _ = await self._lsns(self.t1_conn)
            flushed = await self._lsn_le(self.t1_conn, ins_lsn, flush_lsn)
            self.t1_state = "active"
            self.dirty = True
            self.buffer_rows.append({"id": 500, "tx": "T1"})
            self.wal.append({"lsn": ins_lsn, "tx": "T1", "kind": "insert", "id": 500, "flushed": flushed})
            self.log.append(f"T1: BEGIN; INSERT order 500 at WAL LSN {ins_lsn} (uncommitted).")
            return await self.state()

        if action == "t1_commit":
            if self.t1_conn and not self.t1_conn.closed and self.t1_conn.info.transaction_status == TransactionStatus.INTRANS:
                await self.t1_conn.execute(f"SET LOCAL synchronous_commit = {'on' if self.sync else 'off'}")
                await self.t1_conn.execute("COMMIT")
                ins_lsn, flush_lsn, _ = await self._lsns(self.t1_conn)
                flushed = True if self.sync else await self._lsn_le(self.t1_conn, ins_lsn, flush_lsn)
                self.wal.append({"lsn": ins_lsn, "tx": "T1", "kind": "commit", "flushed": flushed})
                await self._refresh_flushed(self.t1_conn)
                self.t1_state = "committed"
                self.log.append(
                    f"T1: COMMIT at LSN {ins_lsn} ({'fsynced to pg_wal before returning' if self.sync else 'returned asynchronously without waiting for fsync'})."
                )
            await self._close_t1()
            return await self.state()

        if action == "t2_commit":
            async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
                await conn.execute("BEGIN")
                await conn.execute(f"SET LOCAL synchronous_commit = {'on' if self.sync else 'off'}")
                await conn.execute(f"INSERT INTO {SCHEMA}.orders VALUES (501, 'T2')")
                ins_lsn, _, _ = await self._lsns(conn)
                await conn.execute("COMMIT")
                commit_lsn, flush_lsn, _ = await self._lsns(conn)
                flushed = True if self.sync else await self._lsn_le(conn, commit_lsn, flush_lsn)
                self.dirty = True
                self.t2_committed = True
                self.buffer_rows.append({"id": 501, "tx": "T2"})
                self.wal.append({"lsn": ins_lsn, "tx": "T2", "kind": "insert", "id": 501, "flushed": flushed})
                self.wal.append({"lsn": commit_lsn, "tx": "T2", "kind": "commit", "flushed": flushed})
                if self.sync:
                    for r in self.wal:
                        r["flushed"] = True
                self.log.append(
                    f"T2: INSERT order 501; COMMIT at LSN {commit_lsn}. "
                    + ("WAL flushed to disk; heap data page is still dirty in shared_buffers." if self.sync else "Returned before WAL flush.")
                )
            return await self.state()

        if action == "wal_flush":
            async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
                flush_lsn = await self._refresh_flushed(conn)
                for r in self.wal:
                    r["flushed"] = True
                self.log.append(f"WAL writer flushed pg_wal up to {flush_lsn}.")
            return await self.state()

        if action == "checkpoint":
            async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True) as conn:
                await conn.execute("CHECKPOINT")
                _, _, ckpt = await self._lsns(conn)
                self.ckpt_lsn = ckpt
                self.dirty = False
                self.disk_rows = [dict(r) for r in self.buffer_rows]
                for r in self.wal:
                    r["flushed"] = True
                self.wal.append({"lsn": ckpt, "tx": "-", "kind": "checkpoint", "flushed": True})
                self.log.append(f"CHECKPOINT completed at LSN {ckpt}: dirty shared_buffers pages written to disk files.")
            return await self.state()

        if action == "crash":
            cname = await _pg_container()
            self.crash_ts = _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            await self._close_t1()
            rc, _, err = await _run_cmd("docker", "kill", "-s", "SIGKILL", cname)
            if rc != 0:
                raise HTTPException(500, f"docker kill SIGKILL failed on {cname}: {err}")
            self.server = "down"
            self.dirty = False
            lost = [r for r in self.wal if not r["flushed"]]
            self.wal = [r for r in self.wal if r["flushed"]]
            self.log.append(
                f"docker kill -s SIGKILL {cname}: postmaster killed immediately. Shared buffers wiped"
                + (f" ({len(lost)} unflushed WAL record(s) lost)." if lost else ".")
            )
            return await self.state()

        if action == "restart":
            cname = await _pg_container()
            rc, _, err = await _run_cmd("docker", "start", cname)
            if rc != 0:
                raise HTTPException(500, f"docker start failed on {cname}: {err}")

            # Wait for PostgreSQL automatic WAL crash recovery to finish
            recovered_rows: list[tuple[int, str]] = []
            up_ok = False
            for _ in range(40):
                await asyncio.sleep(0.3)
                try:
                    async with await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=True, connect_timeout=2) as conn:
                        async with conn.cursor() as cur:
                            await cur.execute(f"SELECT id, tx FROM {SCHEMA}.orders ORDER BY id")
                            recovered_rows = await cur.fetchall()
                            up_ok = True
                            break
                except Exception:
                    continue

            if not up_ok:
                raise HTTPException(503, "PostgreSQL container started but did not finish recovery in time.")

            # Pull real recovery lines from docker logs
            log_cmd = ["docker", "logs", "--tail", "50"]
            if self.crash_ts:
                log_cmd.extend(["--since", self.crash_ts])
            log_cmd.append(cname)
            _, d_out, d_err = await _run_cmd(*log_cmd)
            combined_logs = (d_out + "\n" + d_err).splitlines()
            interesting = [
                re.sub(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \w+ \[\d+\] LOG:\s*", "pg_log: ", ln.strip())
                for ln in combined_logs
                if any(
                    k in ln.lower()
                    for k in (
                        "not properly shut down",
                        "automatic recovery",
                        "redo starts at",
                        "redo done at",
                        "invalid record length",
                        "ready to accept connections",
                    )
                )
            ]
            for ln in interesting[:6]:
                self.log.append(ln)

            if self.t1_state == "active":
                self.t1_state = "aborted"
                self.log.append("T1 had no COMMIT record in pg_wal, so its row 500 is treated as aborted and invisible.")
            self.server = "up"
            self.buffer_rows = [{"id": r[0], "tx": r[1]} for r in recovered_rows]
            self.disk_rows = [{"id": r[0], "tx": r[1]} for r in recovered_rows]
            self.log.append(f"Recovery complete. Surviving committed orders: {[r[0] for r in recovered_rows]}.")
            return await self.state()

        raise HTTPException(400, f"unknown durability action: {action}")


_DUR = DurabilitySession()


@router.get("/state")
async def get_durability_state():
    async with _DUR.lock:
        return await _DUR.state()


@router.post("/act")
async def act_durability(body: DurabilityActBody):
    async with _DUR.lock:
        return await _DUR.act(body.action, body.sync)


@router.post("/reset")
async def reset_durability():
    async with _DUR.lock:
        return await _DUR.reset()
