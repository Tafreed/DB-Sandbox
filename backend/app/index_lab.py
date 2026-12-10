"""Index lab on real PostgreSQL tables populated with generate_series(1, N).

Populates `lab_index.orders` at scales from 1,000 to 1,000,000 rows, creates/drops real B-tree
indexes on `cust_id`, `created_at`, and `status`, measures real `EXPLAIN (ANALYZE, BUFFERS)`
plans and timings, and measures single-row `INSERT` cost as more indexes are added.
"""
from __future__ import annotations

import asyncio
import json
import time
from typing import Any, Literal

import psycopg
from fastapi import APIRouter, HTTPException
from psycopg import sql
from pydantic import BaseModel

from . import config

router = APIRouter(prefix="/api/index-lab", tags=["index-lab"])

SCHEMA = "lab_index"
ALLOWED_SCALES = {1_000, 10_000, 100_000, 1_000_000}
ALLOWED_COLS = {"cust_id", "created_at", "status"}
QUERIES = {
    "cust": "SELECT * FROM orders WHERE cust_id = 4821",
    "date": "SELECT * FROM orders WHERE created_at > now() - interval '1 day'",
    "status": "SELECT * FROM orders WHERE status = 'shipped'",
}

_LOCK = asyncio.Lock()


class SetupBody(BaseModel):
    rows: int = 100_000
    force: bool = False


class IndexBody(BaseModel):
    column: str
    action: Literal["create", "drop"]


class ExplainBody(BaseModel):
    queryId: str


async def _open(autocommit: bool = False) -> psycopg.AsyncConnection:
    try:
        return await psycopg.AsyncConnection.connect(config.PG_DSN, autocommit=autocommit)
    except psycopg.Error as e:
        raise HTTPException(503, f"PostgreSQL is not reachable: {e}")


async def _list_columns_indexed(cur: psycopg.AsyncCursor) -> list[str]:
    await cur.execute(
        """
        SELECT a.attname
        FROM pg_index i
        JOIN pg_class t ON t.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_class ix ON ix.oid = i.indexrelid
        JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON k.ord = 1
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        WHERE n.nspname = %s AND t.relname = 'orders' AND NOT i.indisprimary AND i.indisvalid
        ORDER BY ix.oid
        """,
        (SCHEMA,),
    )
    return [r[0] for r in await cur.fetchall()]


async def _measure_insert_cost(conn: psycopg.AsyncConnection) -> float:
    """Measure real single-row INSERT execution time (ms) across all current indexes, then roll back."""
    total_ms = 0.0
    runs = 5
    async with conn.cursor() as cur:
        await cur.execute(sql.SQL("SET LOCAL search_path TO {}").format(sql.Identifier(SCHEMA)))
        for k in range(runs):
            await cur.execute("SAVEPOINT __ins_probe")
            await cur.execute(
                "EXPLAIN (ANALYZE, FORMAT JSON) "
                "INSERT INTO orders (id, cust_id, created_at, status, total) "
                "VALUES (%s, 4821, now(), 'shipped', 42)",
                (-100 - k,),
            )
            row = await cur.fetchone()
            doc = row[0][0] if isinstance(row[0], list) else json.loads(row[0])[0]
            total_ms += float(doc.get("Execution Time", 0.03))
            await cur.execute("ROLLBACK TO SAVEPOINT __ins_probe")
            await cur.execute("RELEASE SAVEPOINT __ins_probe")
    await conn.rollback()
    return round(max(0.005, total_ms / runs), 4)


async def _current_row_count(cur: psycopg.AsyncCursor) -> int | None:
    await cur.execute(
        """
        SELECT c.reltuples::bigint
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = %s AND c.relname = 'orders'
        """,
        (SCHEMA,),
    )
    row = await cur.fetchone()
    if row is None:
        return None
    est = int(row[0])
    if est in ALLOWED_SCALES:
        return est
    await cur.execute(sql.SQL("SELECT count(*) FROM {}.orders").format(sql.Identifier(SCHEMA)))
    r2 = await cur.fetchone()
    return int(r2[0]) if r2 else 0


async def _populate(conn: psycopg.AsyncConnection, n: int) -> float:
    t0 = time.perf_counter()
    async with conn.cursor() as cur:
        await cur.execute("SET statement_timeout TO '60s'")
        await cur.execute(sql.SQL("CREATE SCHEMA IF NOT EXISTS {}").format(sql.Identifier(SCHEMA)))
        await cur.execute(sql.SQL("DROP TABLE IF EXISTS {}.orders CASCADE").format(sql.Identifier(SCHEMA)))
        await cur.execute(
            sql.SQL(
                """
                CREATE UNLOGGED TABLE {}.orders (
                    id integer PRIMARY KEY,
                    cust_id integer NOT NULL,
                    created_at timestamptz NOT NULL,
                    status text NOT NULL,
                    total integer NOT NULL
                )
                """
            ).format(sql.Identifier(SCHEMA))
        )
        # Ensure ~12 scattered rows for cust_id = 4821, ~0.27% in the last day, and 62% 'shipped'
        step_4821 = max(1, n // 12)
        distinct_custs = max(100, n // 12)
        await cur.execute(
            sql.SQL(
                """
                INSERT INTO {}.orders (id, cust_id, created_at, status, total)
                SELECT
                    g,
                    CASE
                        WHEN (g %% %s) = 0 AND (g / %s) <= 12 THEN 4821
                        ELSE 1 + ((g * 7919) %% %s)
                    END,
                    now() - (((g %% 365)::text || ' days')::interval) - (((g %% 3600)::text || ' seconds')::interval),
                    CASE
                        WHEN (g %% 100) < 62 THEN 'shipped'
                        WHEN (g %% 100) < 85 THEN 'pending'
                        ELSE 'cancelled'
                    END,
                    10 + (g %% 250)
                FROM generate_series(1, %s) AS g
                """
            ).format(sql.Identifier(SCHEMA)),
            (step_4821, step_4821, distinct_custs, n),
        )
        await cur.execute(sql.SQL("ANALYZE {}.orders").format(sql.Identifier(SCHEMA)))
    await conn.commit()
    return round((time.perf_counter() - t0) * 1000.0, 2)


def _extract_scan_metrics(plan: dict[str, Any]) -> tuple[Literal["seq", "index", "bitmap"], int]:
    """Walk plan tree to determine scan strategy and total rows examined."""
    ntype = plan.get("Node Type", "")
    children = plan.get("Plans") or []
    loops = max(1, int(plan.get("Actual Loops", 1)))
    rows = int(plan.get("Actual Rows", 0)) * loops
    removed = int(plan.get("Rows Removed by Filter", 0)) * loops
    recheck = int(plan.get("Rows Removed by Index Recheck", 0)) * loops

    if ntype == "Bitmap Heap Scan":
        return "bitmap", rows + removed + recheck
    if ntype in ("Index Scan", "Index Only Scan"):
        return "index", rows + removed + recheck
    if ntype == "Seq Scan":
        # Note: under Parallel Seq Scan, Actual Loops = workers + 1 and Actual Rows is per-worker average in JSON!
        return "seq", rows + removed
    for ch in children:
        kind, ex = _extract_scan_metrics(ch)
        if kind in ("bitmap", "index", "seq"):
            return kind, ex
    return "seq", rows + removed


@router.post("/setup")
async def setup_scale(body: SetupBody):
    if body.rows not in ALLOWED_SCALES:
        raise HTTPException(400, f"rows must be one of {sorted(ALLOWED_SCALES)}")
    async with _LOCK:
        async with await _open(autocommit=False) as conn:
            build_ms = 0.0
            async with conn.cursor() as cur:
                existing = await _current_row_count(cur)
            if body.force or existing != body.rows:
                build_ms = await _populate(conn, body.rows)
            async with conn.cursor() as cur:
                indexes = await _list_columns_indexed(cur)
            await conn.commit()
            ins_ms = await _measure_insert_cost(conn)
            return {
                "rows": body.rows,
                "indexes": indexes,
                "buildMs": build_ms,
                "insertCostMs": ins_ms,
            }


@router.post("/index")
async def toggle_index(body: IndexBody):
    if body.column not in ALLOWED_COLS:
        raise HTTPException(400, f"column must be one of {sorted(ALLOWED_COLS)}")
    idx_name = f"orders_{body.column}_idx"
    async with _LOCK:
        async with await _open(autocommit=False) as conn:
            async with conn.cursor() as cur:
                if await _current_row_count(cur) is None:
                    await _populate(conn, 100_000)
                await cur.execute("SET statement_timeout TO '60s'")
                t0 = time.perf_counter()
                if body.action == "create":
                    await cur.execute(
                        sql.SQL("CREATE INDEX IF NOT EXISTS {} ON {}.orders ({})").format(
                            sql.Identifier(idx_name),
                            sql.Identifier(SCHEMA),
                            sql.Identifier(body.column),
                        )
                    )
                else:
                    await cur.execute(
                        sql.SQL("DROP INDEX IF EXISTS {}.{}").format(
                            sql.Identifier(SCHEMA),
                            sql.Identifier(idx_name),
                        )
                    )
                await cur.execute(sql.SQL("ANALYZE {}.orders").format(sql.Identifier(SCHEMA)))
                await conn.commit()
                act_ms = round((time.perf_counter() - t0) * 1000.0, 2)
                indexes = await _list_columns_indexed(cur)
                await conn.commit()
            ins_ms = await _measure_insert_cost(conn)
            return {"indexes": indexes, "actionMs": act_ms, "insertCostMs": ins_ms}


@router.post("/explain")
async def run_explain(body: ExplainBody):
    q_sql = QUERIES.get(body.queryId)
    if not q_sql:
        raise HTTPException(400, f"unknown queryId {body.queryId}")
    async with _LOCK:
        async with await _open(autocommit=False) as conn:
            async with conn.cursor() as cur:
                if await _current_row_count(cur) is None:
                    await _populate(conn, 100_000)
                await cur.execute(sql.SQL("SET LOCAL search_path TO {}").format(sql.Identifier(SCHEMA)))
                await cur.execute("SET LOCAL statement_timeout TO '15s'")

                # 1. Structured JSON plan for exact timings and scan metrics
                await cur.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + q_sql)
                jrow = await cur.fetchone()
                doc = jrow[0][0] if isinstance(jrow[0], list) else json.loads(jrow[0])[0]
                root = doc["Plan"]
                exec_ms = round(float(doc.get("Execution Time", 0.05)), 3)
                plan_ms = round(float(doc.get("Planning Time", 0.05)), 3)
                scan_kind, examined = _extract_scan_metrics(root)
                rows_out = int(root.get("Actual Rows", 0))

                # 2. Human-readable psql EXPLAIN (ANALYZE, BUFFERS) text
                await cur.execute("EXPLAIN (ANALYZE, BUFFERS) " + q_sql)
                text_lines = [r[0] for r in await cur.fetchall()]
                indexes = await _list_columns_indexed(cur)
            await conn.rollback()
            return {
                "ms": max(0.001, exec_ms),
                "planMs": plan_ms,
                "plan": "\n".join(text_lines),
                "scanKind": scan_kind,
                "examined": examined,
                "rowsOut": rows_out,
                "indexes": indexes,
            }
