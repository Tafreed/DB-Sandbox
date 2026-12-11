"""PostgreSQL adapter: real SQL, EXPLAIN (ANALYZE, FORMAT JSON), AFTER ROW change trigger, pg_locks, and PREPARE validation.

Each sandbox is isolated in its own PostgreSQL schema `sb_<sandbox>`.
- Plan steps and real per-operator timings come from `EXPLAIN (ANALYZE, FORMAT JSON)` walked leaf-first.
- Row touches on reads come from probing primary keys on the scanned tables inside the same repeatable-read snapshot.
- Row touches on writes (`INSERT`, `UPDATE`, `DELETE`) come from an `AFTER INSERT OR UPDATE OR DELETE FOR EACH ROW` PL/pgSQL trigger writing `to_jsonb(OLD)` / `to_jsonb(NEW)` into `__dbsb_changes`.
- Lock summaries come from querying `pg_locks` for `pg_backend_pid()` before transaction commit.
- `validate()` uses `PREPARE` inside a rolled-back transaction (with transactional DDL fallback) and maps `diag.statement_position` back to editor line/column ranges.
"""
from __future__ import annotations

import datetime as _dt
import difflib
import json
import re
import time
from decimal import Decimal
from typing import Any, AsyncIterator, Literal

import psycopg
from psycopg import sql as psql
from psycopg.rows import dict_row

from .. import config
from ..contract import Data, Diagnostic, Done, Error, ExecEvent, Preset, Release, Result, Step, Touch

INTERNAL_CHANGE_TABLE = "__dbsb_changes"
INTERNAL_TRIGGER_FN = "__dbsb_capture"
SEED_ORDER = {"customers": 0, "products": 1, "orders": 2}

DENIED_SQL = re.compile(
    r"\b(ALTER\s+SYSTEM|COPY\s+.*\bPROGRAM\b|SET\s+(?:SESSION\s+|LOCAL\s+)?(?:search_path|role|session_authorization)\b|"
    r"RESET\s+(?:search_path|role|all)\b|CREATE\s+(?:OR\s+REPLACE\s+)?(?:LANGUAGE|EXTENSION|ROLE|USER|DATABASE|SCHEMA|TABLESPACE)\b|"
    r"DROP\s+(?:SCHEMA|DATABASE|ROLE|USER|EXTENSION)\b|GRANT\b|REVOKE\b|"
    r"pg_terminate_backend|pg_cancel_backend|pg_read_file|pg_read_binary_file|pg_write_file|pg_ls_dir|"
    r"lo_import|lo_export|dblink\w*|set_config)\b",
    re.I | re.S,
)
# Sandbox schemas: sb_<name> (PostgreSQL), sbts_<name> (TimescaleDB), sbvec_<name> (pgvector)
# TimescaleDB keeps every sandbox's chunks in _timescaledb_internal, so that schema is off limits too.
CROSS_SCHEMA = re.compile(r"\b(sb(?:ts|vec)?_[a-z0-9_]+|public|information_schema|_timescaledb_internal|_timescaledb_catalog)\s*\.", re.I)

PRESETS = [
    Preset(
        name="Read with join",
        blurb="Index scan on orders, then join two tables",
        query=(
            "SELECT c.name, p.name AS product, o.qty\n"
            "FROM orders o\n"
            "JOIN customers c ON c.id = o.cust_id\n"
            "JOIN products p ON p.id = o.prod_id\n"
            "WHERE o.cust_id = 2;"
        ),
    ),
    Preset(
        name="Full table scan",
        blurb="No index on city, so every row is read",
        query="SELECT name, city\nFROM customers\nWHERE city = 'Osaka';",
    ),
    Preset(
        name="Insert an order",
        blurb="Foreign key checks, heap write, WAL flush",
        query="INSERT INTO orders (cust_id, prod_id, qty, created_at)\nVALUES (3, 11, 2, '2026-12-10');",
    ),
    Preset(
        name="Update stock",
        blurb="Row lock, new row version, commit",
        query="UPDATE products\nSET stock = stock - 1\nWHERE id = 11;",
    ),
    Preset(
        name="Break a constraint",
        blurb="Stock cannot go below zero, so it rolls back",
        query="UPDATE products\nSET stock = stock - 1\nWHERE id = 14;",
    ),
    Preset(
        name="Revenue by city",
        blurb="Join, group, sort",
        query=(
            "SELECT c.city, SUM(p.price * o.qty) AS revenue\n"
            "FROM orders o\n"
            "JOIN customers c ON c.id = o.cust_id\n"
            "JOIN products p ON p.id = o.prod_id\n"
            "GROUP BY c.city\n"
            "ORDER BY revenue DESC;"
        ),
    ),
    Preset(
        name="Delete a customer",
        blurb="Blocked by the foreign key from orders",
        query="DELETE FROM customers\nWHERE id = 1;",
    ),
    Preset(
        name="Create an index",
        blurb='Then rerun "Full table scan"',
        query="CREATE INDEX customers_city_idx ON customers (city);",
    ),
]


def _schema_name(sandbox: str, prefix: str = "sb_") -> str:
    if not re.fullmatch(r"[a-z0-9_]{1,32}", sandbox):
        raise ValueError("Invalid sandbox name")
    return f"{prefix}{sandbox}"


def _json_val(v: Any) -> Any:
    if isinstance(v, Decimal):
        return int(v) if v == v.to_integral_value() else float(v)
    if isinstance(v, (_dt.date, _dt.datetime, _dt.time)):
        return v.isoformat()
    if isinstance(v, memoryview):
        return bytes(v).hex()
    if isinstance(v, bytes):
        return v.hex()
    if isinstance(v, (list, tuple)):
        return [_json_val(x) for x in v]
    if isinstance(v, dict):
        return {k: _json_val(x) for k, x in v.items()}
    return v


def _clean_pg_error(e: BaseException) -> str:
    if isinstance(e, psycopg.Error) and getattr(e, "diag", None):
        primary = e.diag.message_primary or str(e).splitlines()[0]
        detail = e.diag.message_detail
        if detail and detail not in primary:
            p = primary.rstrip(".")
            return f"{p}. {detail}"
        return primary
    msg = str(e).strip()
    return msg.splitlines()[0] if msg else "Query failed"


def split_sql(query: str) -> list[tuple[str, int]]:
    """Split a SQL string into [(statement_text, char_offset_in_query), ...]."""
    out: list[tuple[str, int]] = []
    n = len(query)
    i = 0
    stmt_start = 0

    def emit(end_idx: int) -> None:
        raw = query[stmt_start:end_idx]
        # Advance past leading whitespace and SQL comments so offset matches the statement start
        p = 0
        m_len = len(raw)
        while p < m_len:
            while p < m_len and raw[p].isspace():
                p += 1
            if raw.startswith("--", p):
                nl = raw.find("\n", p + 2)
                p = m_len if nl < 0 else nl + 1
            elif raw.startswith("/*", p):
                end_c = raw.find("*/", p + 2)
                p = m_len if end_c < 0 else end_c + 2
            else:
                break
        body = raw[p:].rstrip()
        if body:
            out.append((body, stmt_start + p))

    while i < n:
        c = query[i]
        # Line comment --
        if c == "-" and i + 1 < n and query[i + 1] == "-":
            j = query.find("\n", i + 2)
            i = n if j < 0 else j + 1
            continue
        # Block comment /* ... */
        if c == "/" and i + 1 < n and query[i + 1] == "*":
            j = query.find("*/", i + 2)
            i = n if j < 0 else j + 2
            continue
        # Single-quoted string
        if c == "'":
            i += 1
            while i < n:
                if query[i] == "'":
                    if i + 1 < n and query[i + 1] == "'":
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
            continue
        # Double-quoted identifier
        if c == '"':
            i += 1
            while i < n:
                if query[i] == '"':
                    if i + 1 < n and query[i + 1] == '"':
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
            continue
        # Dollar-quoted string $tag$...$tag$
        if c == "$":
            m = re.match(r"\$([A-Za-z_]\w*)?\$", query[i:])
            if m:
                tag = m.group(0)
                end_tag = query.find(tag, i + len(tag))
                i = n if end_tag < 0 else end_tag + len(tag)
                continue
        if c == ";":
            emit(i)
            stmt_start = i + 1
        i += 1
    if stmt_start < n:
        emit(n)
    return out


def self_strip_comments_check(s: str) -> str:
    """Strip leading/trailing SQL comments to check whether a statement has real tokens."""
    cur = s.strip()
    while cur:
        if cur.startswith("--"):
            nl = cur.find("\n")
            cur = "" if nl < 0 else cur[nl + 1:].strip()
        elif cur.startswith("/*"):
            end = cur.find("*/")
            cur = "" if end < 0 else cur[end + 2:].strip()
        else:
            break
    return cur


def _first_keyword(stmt: str) -> str:
    s = self_strip_comments_check(stmt)
    m = re.match(r"([A-Za-z]+)", s)
    return m.group(1).upper() if m else ""


def _pos_at(text: str, offset: int) -> tuple[int, int]:
    offset = max(0, min(offset, len(text)))
    line = text.count("\n", 0, offset) + 1
    col = offset - (text.rfind("\n", 0, offset) + 1) + 1
    return line, col


def _token_len_at(text: str, offset: int) -> int:
    if offset >= len(text):
        return 1
    m = re.match(r'[A-Za-z_][\w.]*|"[^"]*"|\'[^\']*\'|\S+', text[offset:])
    return max(1, len(m.group(0)) if m else 1)


def _check_safe(stmt: str, own_schema: str) -> str | None:
    if DENIED_SQL.search(stmt):
        return "That administrative command is disabled in the sandbox."
    if INTERNAL_CHANGE_TABLE in stmt or INTERNAL_TRIGGER_FN in stmt:
        return "Internal sandbox helpers cannot be queried directly."
    for m in CROSS_SCHEMA.finditer(stmt):
        sch = m.group(1).lower()
        if sch != own_schema.lower():
            return f'Cross-schema access ("{sch}") is not allowed in an isolated sandbox.'
    return None


def _table_refs(sql_text: str) -> list[tuple[str, str]]:
    """Extract [(table_name, alias), ...] from FROM / JOIN clauses for read-touch probing."""
    out: list[tuple[str, str]] = []
    stop = {
        "WHERE", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "ON", "USING",
        "GROUP", "ORDER", "LIMIT", "OFFSET", "HAVING", "WINDOW", "FOR", "UNION",
        "INTERSECT", "EXCEPT", "NATURAL", "LATERAL", "SET", "VALUES", "RETURNING",
    }
    pat = re.compile(r"\b(?:FROM|JOIN)\s+([a-zA-Z_]\w*)(?:\s+(?:AS\s+)?([a-zA-Z_]\w*))?", re.I)
    for m in pat.finditer(sql_text):
        tbl = m.group(1)
        alias = m.group(2)
        if alias and alias.upper() in stop:
            alias = None
        out.append((tbl, alias or tbl))
    return out


def _cut_from_clause(sql_text: str) -> str | None:
    """Return `FROM ... [WHERE ...]` trimmed before GROUP BY / ORDER BY / LIMIT / HAVING / FOR / UNION."""
    # Avoid CTE queries where the first FROM belongs to a WITH subquery
    if _first_keyword(sql_text) != "SELECT":
        return None
    # Walk top-level (depth 0) to find FROM and the cut clause
    depth = 0
    in_sq = False
    from_idx: int | None = None
    i = 0
    n = len(sql_text)
    end_idx = n
    stop_re = re.compile(r"^(GROUP\s+BY|HAVING|WINDOW|ORDER\s+BY|LIMIT|OFFSET|FETCH|FOR\s+(?:NO\s+KEY\s+)?(?:UPDATE|SHARE)|UNION|INTERSECT|EXCEPT)\b", re.I)
    from_re = re.compile(r"^FROM\b", re.I)
    while i < n:
        ch = sql_text[i]
        if ch == "'":
            in_sq = not in_sq
            i += 1
            continue
        if in_sq:
            i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif depth == 0 and (i == 0 or not (sql_text[i - 1].isalnum() or sql_text[i - 1] == "_")):
            if from_idx is None and from_re.match(sql_text[i:]):
                from_idx = i
            elif from_idx is not None and stop_re.match(sql_text[i:]):
                end_idx = i
                break
        i += 1
    if from_idx is None:
        return None
    return sql_text[from_idx:end_idx].strip()


SEED_DDL = f"""
CREATE TABLE {INTERNAL_CHANGE_TABLE} (
    seq bigserial PRIMARY KEY,
    op text NOT NULL,
    tbl text NOT NULL,
    old_row jsonb,
    new_row jsonb
);

CREATE OR REPLACE FUNCTION {INTERNAL_TRIGGER_FN}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        INSERT INTO {INTERNAL_CHANGE_TABLE} (op, tbl, old_row, new_row)
        VALUES (TG_OP, TG_TABLE_NAME, to_jsonb(OLD), NULL);
        RETURN OLD;
    ELSIF TG_OP = 'UPDATE' THEN
        INSERT INTO {INTERNAL_CHANGE_TABLE} (op, tbl, old_row, new_row)
        VALUES (TG_OP, TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW));
        RETURN NEW;
    ELSE
        INSERT INTO {INTERNAL_CHANGE_TABLE} (op, tbl, old_row, new_row)
        VALUES (TG_OP, TG_TABLE_NAME, NULL, to_jsonb(NEW));
        RETURN NEW;
    END IF;
END;
$$;
"""

SEED_TABLES_SQL = f"""
CREATE TABLE customers (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    name text,
    city text
);

CREATE TABLE products (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    name text,
    price numeric(8,2),
    stock integer CONSTRAINT products_stock_check CHECK (stock >= 0)
);

CREATE TABLE orders (
    id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    cust_id integer CONSTRAINT orders_cust_id_fkey REFERENCES customers(id),
    prod_id integer CONSTRAINT orders_prod_id_fkey REFERENCES products(id),
    qty integer,
    created_at date DEFAULT CURRENT_DATE
);

CREATE INDEX orders_cust_id_idx ON orders (cust_id);

INSERT INTO customers (id, name, city) VALUES
    (1, 'Ana', 'Lisbon'), (2, 'Ben', 'Austin'), (3, 'Chen', 'Osaka'), (4, 'Dee', 'Austin'),
    (5, 'Eli', 'Berlin'), (6, 'Fay', 'Lisbon'), (7, 'Gus', 'Toronto'), (8, 'Hana', 'Osaka');

INSERT INTO products (id, name, price, stock) VALUES
    (10, 'Keyboard', 49, 1), (11, 'Mouse', 25, 8), (12, 'Monitor', 189, 3),
    (13, 'Webcam', 59, 5), (14, 'Headset', 79, 0), (15, 'USB cable', 9, 40);

INSERT INTO orders (id, cust_id, prod_id, qty, created_at) VALUES
    (100, 1, 11, 1, '2026-11-02'), (101, 2, 12, 1, '2026-11-03'), (102, 2, 10, 1, '2026-11-05'),
    (103, 1, 12, 1, '2026-11-08'), (104, 4, 15, 3, '2026-11-09'), (105, 5, 13, 1, '2026-11-12'),
    (106, 4, 11, 2, '2026-11-15'), (107, 6, 15, 1, '2026-11-18'), (108, 2, 15, 2, '2026-11-21'),
    (109, 7, 12, 1, '2026-11-25'), (110, 1, 13, 1, '2026-11-28'), (111, 5, 11, 1, '2026-12-01');

SELECT setval(pg_get_serial_sequence('customers', 'id'), 8, true);
SELECT setval(pg_get_serial_sequence('products', 'id'), 15, true);
SELECT setval(pg_get_serial_sequence('orders', 'id'), 111, true);

CREATE TRIGGER __dbsb_trg_customers AFTER INSERT OR UPDATE OR DELETE ON customers
    FOR EACH ROW EXECUTE FUNCTION {INTERNAL_TRIGGER_FN}();
CREATE TRIGGER __dbsb_trg_products AFTER INSERT OR UPDATE OR DELETE ON products
    FOR EACH ROW EXECUTE FUNCTION {INTERNAL_TRIGGER_FN}();
CREATE TRIGGER __dbsb_trg_orders AFTER INSERT OR UPDATE OR DELETE ON orders
    FOR EACH ROW EXECUTE FUNCTION {INTERNAL_TRIGGER_FN}();

ANALYZE customers, products, orders;
"""


class PostgresAdapter:
    """Real PostgreSQL. Extension engines (TimescaleDB, pgvector) subclass this and override
    the class attributes below plus the `_viz` hook; everything else is shared."""

    id = "pg"
    lang = "sql"
    label = "PostgreSQL"
    presets = PRESETS
    dsn_setting = "PG_DSN"  # attribute of app.config holding the connection string
    schema_prefix = "sb_"  # each sandbox is the schema <prefix><sandbox>
    seed_sql = SEED_TABLES_SQL
    seed_order = SEED_ORDER
    extra_search_path: tuple[str, ...] = ()  # e.g. ("public",) where extension types and functions live

    def _schema(self, sandbox: str) -> str:
        return _schema_name(sandbox, self.schema_prefix)

    def _sandbox_of(self, schema: str) -> str:
        return schema[len(self.schema_prefix):] if schema.startswith(self.schema_prefix) else schema

    def _search_path(self, schema: str) -> psql.Composed:
        names = [psql.Identifier(schema), *(psql.Identifier(n) for n in self.extra_search_path)]
        return psql.SQL("SET LOCAL search_path TO {}").format(psql.SQL(", ").join(names))

    async def _viz(self, conn: psycopg.AsyncConnection, schema: str, sandbox: str, tables: list[dict[str, Any]]) -> dict[str, Any] | None:
        """The engine-specific visual for the snapshot (see Viz in contract.py). None for plain PostgreSQL."""
        return None

    def _modify_root(self, root: dict[str, Any]) -> dict[str, Any]:
        """The ModifyTable node of a write plan. Extensions that wrap it (TimescaleDB) unwrap it here."""
        return root

    async def _open(self, autocommit: bool = False) -> psycopg.AsyncConnection:
        return await psycopg.AsyncConnection.connect(getattr(config, self.dsn_setting), autocommit=autocommit)

    async def connect(self) -> None:
        conn = await self._open(autocommit=True)
        await conn.close()

    async def close(self) -> None:
        pass

    async def health(self) -> bool:
        try:
            async with await self._open(autocommit=True) as conn:
                async with conn.cursor() as cur:
                    await cur.execute("SELECT 1")
                    return (await cur.fetchone()) == (1,)
        except Exception:
            return False

    async def _ensure_schema(self, conn: psycopg.AsyncConnection, sandbox: str) -> str:
        schema = self._schema(sandbox)
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT 1 FROM information_schema.schemata WHERE schema_name = %s",
                (schema,),
            )
            exists = await cur.fetchone() is not None
        if not exists:
            await self._reset_conn(conn, sandbox, "seeded")
        return schema

    async def _set_session(self, cur: psycopg.AsyncCursor, schema: str, tune_planner: bool = True) -> None:
        await cur.execute(self._search_path(schema))
        await cur.execute(psql.SQL("SET LOCAL statement_timeout TO {}").format(psql.Literal(f"{config.STATEMENT_TIMEOUT_MS}ms")))
        await cur.execute("SET LOCAL lock_timeout TO '3000ms'")
        if tune_planner:
            # Make indexes naturally win when they filter rows on small educational tables,
            # while unfiltered queries and unindexed columns still choose Seq Scan.
            await cur.execute("SET LOCAL random_page_cost TO 0.4")
            await cur.execute("SET LOCAL cpu_tuple_cost TO 0.5")
            await cur.execute("SET LOCAL enable_bitmapscan TO off")

    async def _reset_conn(
        self,
        conn: psycopg.AsyncConnection,
        sandbox: str,
        mode: Literal["seeded", "empty"] = "seeded",
    ) -> None:
        schema = self._schema(sandbox)
        async with conn.cursor() as cur:
            await cur.execute(psql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(psql.Identifier(schema)))
            await cur.execute(psql.SQL("CREATE SCHEMA {}").format(psql.Identifier(schema)))
            await cur.execute(self._search_path(schema))
            await cur.execute(SEED_DDL)
            if mode == "seeded":
                await cur.execute(self.seed_sql)
        await conn.commit()

    async def reset(self, sandbox: str, mode: Literal["seeded", "empty"] = "seeded") -> None:
        async with await self._open(autocommit=False) as conn:
            await self._reset_conn(conn, sandbox, mode)

    async def _attach_triggers(self, cur: psycopg.AsyncCursor, schema: str) -> None:
        """Ensure every user table in `schema` has the AFTER ROW change trigger attached."""
        await cur.execute(
            """
            SELECT c.relname
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = %s
              AND c.relkind = 'r'
              AND c.relname <> %s
              AND NOT EXISTS (
                  SELECT 1 FROM pg_trigger t
                  WHERE t.tgrelid = c.oid AND t.tgname = '__dbsb_trg_' || c.relname
              )
            """,
            (schema, INTERNAL_CHANGE_TABLE),
        )
        missing = [r[0] for r in await cur.fetchall()]
        for tbl in missing:
            trg_name = f"__dbsb_trg_{tbl}"
            await cur.execute(
                psql.SQL(
                    "CREATE TRIGGER {} AFTER INSERT OR UPDATE OR DELETE ON {}.{} "
                    "FOR EACH ROW EXECUTE FUNCTION {}.{}()"
                ).format(
                    psql.Identifier(trg_name),
                    psql.Identifier(schema),
                    psql.Identifier(tbl),
                    psql.Identifier(schema),
                    psql.Identifier(INTERNAL_TRIGGER_FN),
                )
            )

    async def _catalog(self, cur: psycopg.AsyncCursor, schema: str) -> dict[str, dict[str, Any]]:
        """Read tables, columns, PKs, FKs, CHECKs, and indexes in `schema`."""
        await cur.execute(
            """
            SELECT c.oid, c.relname
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = %s AND c.relkind = 'r' AND c.relname <> %s
            ORDER BY c.oid
            """,
            (schema, INTERNAL_CHANGE_TABLE),
        )
        raw_tables = await cur.fetchall()
        raw_tables.sort(key=lambda r: (self.seed_order.get(r[1], 100), r[0]))

        if not raw_tables:
            return {}

        # Columns
        await cur.execute(
            """
            SELECT c.relname AS table_name,
                   a.attname AS col_name,
                   pg_catalog.format_type(a.atttypid, a.atttypmod) AS col_type,
                   a.attnum
            FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = %s
              AND c.relkind = 'r'
              AND c.relname <> %s
              AND a.attnum > 0
              AND NOT a.attisdropped
            ORDER BY c.oid, a.attnum
            """,
            (schema, INTERNAL_CHANGE_TABLE),
        )
        cols_by_tbl: dict[str, list[dict[str, Any]]] = {t[1]: [] for t in raw_tables}
        for tbl, col_name, col_type, _ in await cur.fetchall():
            if tbl in cols_by_tbl:
                cols_by_tbl[tbl].append({"name": col_name, "type": col_type})

        # Constraints (PK, FK, CHECK)
        await cur.execute(
            """
            SELECT c.relname AS table_name,
                   con.conname,
                   con.contype,
                   pg_get_constraintdef(con.oid) AS condef,
                   ARRAY(
                       SELECT a.attname
                       FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                       JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                       ORDER BY k.ord
                   ) AS cols,
                   rc.relname AS ref_table,
                   ARRAY(
                       SELECT a.attname
                       FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
                       JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
                       ORDER BY k.ord
                   ) AS ref_cols
            FROM pg_constraint con
            JOIN pg_class c ON c.oid = con.conrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            LEFT JOIN pg_class rc ON rc.oid = con.confrelid
            WHERE n.nspname = %s AND c.relname <> %s
            """,
            (schema, INTERNAL_CHANGE_TABLE),
        )
        pks: dict[str, set[str]] = {t[1]: set() for t in raw_tables}
        fks: dict[tuple[str, str], str] = {}
        fks_detail: list[dict[str, str]] = []
        notes: dict[tuple[str, str], str] = {}
        for tbl, conname, contype, condef, cols, ref_tbl, ref_cols in await cur.fetchall():
            ct = contype.decode() if isinstance(contype, bytes) else str(contype)
            if ct == "p":
                pks.setdefault(tbl, set()).update(cols or [])
            elif ct == "f" and cols and ref_tbl and ref_cols:
                fks[(tbl, cols[0])] = f"{ref_tbl}.{ref_cols[0]}"
                fks_detail.append({
                    "name": conname,
                    "table": tbl,
                    "column": cols[0],
                    "ref_table": ref_tbl,
                    "ref_column": ref_cols[0],
                })
            elif ct == "c" and cols and len(cols) == 1:
                m = re.match(r"^CHECK\s*\((.+)\)$", condef or "", re.I)
                expr = m.group(1).strip("()") if m else (condef or "")
                notes[(tbl, cols[0])] = f"check {expr}"

        # Indexes
        await cur.execute(
            """
            SELECT t.relname AS table_name,
                   ix.relname AS index_name,
                   a.attname AS col_name,
                   i.indisprimary
            FROM pg_index i
            JOIN pg_class t ON t.oid = i.indrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            JOIN pg_class ix ON ix.oid = i.indexrelid
            JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON k.ord = 1
            JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
            WHERE n.nspname = %s AND t.relname <> %s AND i.indisvalid
            ORDER BY i.indisprimary DESC, ix.oid
            """,
            (schema, INTERNAL_CHANGE_TABLE),
        )
        idx_by_tbl: dict[str, list[dict[str, str]]] = {t[1]: [] for t in raw_tables}
        for tbl, idx_name, col_name, _ in await cur.fetchall():
            if tbl in idx_by_tbl:
                idx_by_tbl[tbl].append({"name": idx_name, "column": col_name})

        meta: dict[str, dict[str, Any]] = {}
        for _, tbl in raw_tables:
            indexes = idx_by_tbl[tbl]
            pk_set = pks.get(tbl, set())
            columns: list[dict[str, Any]] = []
            pk_col: str | None = None
            for c in cols_by_tbl[tbl]:
                col_entry: dict[str, Any] = {"name": c["name"], "type": c["type"]}
                if c["name"] in pk_set:
                    col_entry["pk"] = True
                    if pk_col is None:
                        pk_col = c["name"]
                if (tbl, c["name"]) in fks:
                    col_entry["fk"] = fks[(tbl, c["name"])]
                # Prefer non-pkey index name on non-PK columns, or pkey on PK column
                ix = next((i["name"] for i in indexes if i["column"] == c["name"]), None)
                if ix:
                    col_entry["indexed"] = ix
                if (tbl, c["name"]) in notes:
                    col_entry["note"] = notes[(tbl, c["name"])]
                columns.append(col_entry)
            if pk_col is None and columns:
                pk_col = columns[0]["name"]
            meta[tbl] = {
                "columns": columns,
                "indexes": indexes,
                "pk": pk_col or "id",
                "fks": [f for f in fks_detail if f["table"] == tbl or f["ref_table"] == tbl],
            }
        return meta

    async def _snapshot_conn(self, conn: psycopg.AsyncConnection, sandbox: str) -> dict[str, Any]:
        schema = self._schema(sandbox)
        async with conn.cursor() as cur:
            meta = await self._catalog(cur, schema)
        tables: list[dict[str, Any]] = []
        async with conn.cursor(row_factory=dict_row) as dcur:
            for tbl, info in meta.items():
                pk = info["pk"]
                cols = [c["name"] for c in info["columns"]]
                if pk and pk in cols:
                    q = psql.SQL("SELECT * FROM {}.{} ORDER BY {} LIMIT %s").format(
                        psql.Identifier(schema), psql.Identifier(tbl), psql.Identifier(pk)
                    )
                else:
                    q = psql.SQL("SELECT * FROM {}.{} ORDER BY ctid LIMIT %s").format(
                        psql.Identifier(schema), psql.Identifier(tbl)
                    )
                await dcur.execute(q, (config.MAX_ROWS,))
                rows = [{k: _json_val(v) for k, v in r.items()} for r in await dcur.fetchall()]
                tables.append({
                    "name": tbl,
                    "columns": info["columns"],
                    "rows": rows,
                    "indexes": info["indexes"],
                })
        snap: dict[str, Any] = {"kind": "tables", "tables": tables}
        viz = await self._viz(conn, schema, sandbox, tables)
        if viz:
            snap["viz"] = viz
        return snap

    async def snapshot(self, sandbox: str) -> dict[str, Any]:
        async with await self._open(autocommit=False) as conn:
            await self._ensure_schema(conn, sandbox)
            snap = await self._snapshot_conn(conn, sandbox)
            await conn.rollback()
            return snap

    async def validate(self, sandbox: str, query: str) -> list[Diagnostic]:
        if not query or not query.strip():
            return []
        stmts = split_sql(query)
        if not stmts:
            return []

        schema = self._schema(sandbox)
        diags: list[Diagnostic] = []
        async with await self._open(autocommit=False) as conn:
            await self._ensure_schema(conn, sandbox)
            try:
                async with conn.cursor() as cur:
                    await self._set_session(cur, schema, tune_planner=False)
                    meta = await self._catalog(cur, schema)
                    known_tables = list(meta.keys())

                    for idx, (stmt, stmt_offset) in enumerate(stmts):
                        unsafe = _check_safe(stmt, schema)
                        if unsafe:
                            line, col = _pos_at(query, stmt_offset)
                            diags.append(Diagnostic(
                                message=unsafe,
                                line=line,
                                col=col,
                                endCol=col + _token_len_at(query, stmt_offset),
                                severity="error",
                            ))
                            continue

                        target = stmt
                        lead_shift = 0
                        m_exp = re.match(r"^EXPLAIN(?:\s*\([^)]*\)|\s+ANALYZE|\s+VERBOSE)*\s+", target, re.I)
                        if m_exp:
                            lead_shift = m_exp.end()
                            target = target[lead_shift:]

                        kw = _first_keyword(target)
                        if kw in {"BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE"}:
                            continue

                        prep_name = f"__dbsb_v_{idx}"
                        await cur.execute("SAVEPOINT __dbsb_val_sp")
                        try:
                            if kw in {"SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "VALUES", "TABLE", "MERGE"}:
                                prefix = f"PREPARE {prep_name} AS\n"
                                await cur.execute(prefix + target)
                                await cur.execute(psql.SQL("DEALLOCATE {}").format(psql.Identifier(prep_name)))
                            else:
                                # Transactional DDL validation (rolled back at end of validate)
                                prefix = ""
                                await cur.execute(target)
                            await cur.execute("RELEASE SAVEPOINT __dbsb_val_sp")
                        except psycopg.Error as e:
                            await cur.execute("ROLLBACK TO SAVEPOINT __dbsb_val_sp")
                            await cur.execute("RELEASE SAVEPOINT __dbsb_val_sp")
                            msg = _clean_pg_error(e)
                            hint = getattr(e.diag, "hint", None) if getattr(e, "diag", None) else None
                            if hint:
                                msg = f"{msg} ({hint})"
                            elif "relation" in msg and "does not exist" in msg:
                                rm = re.search(r'relation "([^"]+)" does not exist', msg)
                                if rm:
                                    sug = difflib.get_close_matches(rm.group(1), known_tables, n=1, cutoff=0.6)
                                    if sug:
                                        msg = f'{msg}. Did you mean "{sug[0]}"?'

                            pos_str = getattr(e.diag, "statement_position", None) if getattr(e, "diag", None) else None
                            if pos_str and str(pos_str).isdigit():
                                rel_pos = max(0, int(pos_str) - len(prefix) - 1)
                                abs_off = stmt_offset + lead_shift + rel_pos
                                line, col = _pos_at(query, abs_off)
                                end_col = col + _token_len_at(query, abs_off)
                            else:
                                line, col = _pos_at(query, stmt_offset)
                                line_str = query.splitlines()[line - 1] if line - 1 < len(query.splitlines()) else ""
                                end_col = max(col + 1, len(line_str) + 1)
                            diags.append(Diagnostic(
                                message=msg,
                                line=line,
                                col=col,
                                endCol=end_col,
                                severity="error",
                            ))
            finally:
                await conn.rollback()
        return diags

    async def _read_locks_summary(self, cur: psycopg.AsyncCursor, schema: str) -> str:
        """Inspect real locks held by this backend in pg_locks before commit."""
        await cur.execute(
            """
            SELECT DISTINCT l.mode, COALESCE(c.relname, l.locktype) AS target, c.relkind
            FROM pg_locks l
            LEFT JOIN pg_class c ON c.oid = l.relation
            LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE l.pid = pg_backend_pid()
              AND l.granted
              AND (n.nspname = %s OR l.locktype IN ('tuple'))
              AND COALESCE(c.relname, '') <> %s
            ORDER BY l.mode
            """,
            (schema, INTERNAL_CHANGE_TABLE),
        )
        rows = await cur.fetchall()
        table_locks = [
            (mode, target)
            for mode, target, relkind in rows
            if (relkind in (b"r", "r") or relkind is None) and target != "virtualxid"
        ]
        if not table_locks:
            return "none"
        modes = sorted({m for m, _ in table_locks})
        if modes == ["AccessShareLock"]:
            return "AccessShareLock (table level only)"
        parts = [f"{m} on {', '.join(sorted({t for md, t in table_locks if md == m}))}" for m in modes]
        return "; ".join(parts)

    async def _table_all_pks(
        self,
        cur: psycopg.AsyncCursor,
        schema: str,
        table: str,
        meta: dict[str, dict[str, Any]],
    ) -> list[Any]:
        if table not in meta:
            return []
        pk = meta[table]["pk"]
        await cur.execute(
            psql.SQL("SELECT {} FROM {}.{} ORDER BY {} LIMIT %s").format(
                psql.Identifier(pk), psql.Identifier(schema), psql.Identifier(table), psql.Identifier(pk)
            ),
            (config.MAX_ROWS,),
        )
        return [_json_val(r[0]) for r in await cur.fetchall() if r[0] is not None]

    async def _probe_read_touches(
        self,
        cur: psycopg.AsyncCursor,
        schema: str,
        stmt: str,
        meta: dict[str, dict[str, Any]],
    ) -> dict[str, list[Any]]:
        """Find which PK values of each table/alias survive the query's FROM/JOIN/WHERE."""
        refs = [(t, a) for t, a in _table_refs(stmt) if t in meta]
        from_clause = _cut_from_clause(stmt)
        if not refs or not from_clause:
            return {}
        select_cols = ", ".join(
            f'"{a}"."{meta[t]["pk"]}" AS "__pk_{i}"' for i, (t, a) in enumerate(refs)
        )
        probe_sql = f"SELECT {select_cols} {from_clause} LIMIT {config.MAX_ROWS}"
        await cur.execute("SAVEPOINT __dbsb_probe")
        try:
            await cur.execute(probe_sql)
            rows = await cur.fetchall()
            await cur.execute("RELEASE SAVEPOINT __dbsb_probe")
        except psycopg.Error:
            await cur.execute("ROLLBACK TO SAVEPOINT __dbsb_probe")
            await cur.execute("RELEASE SAVEPOINT __dbsb_probe")
            return {}

        by_alias: dict[str, list[Any]] = {}
        for i, (_, alias) in enumerate(refs):
            seen: list[Any] = []
            seen_set: set[Any] = set()
            for r in rows:
                v = _json_val(r[i])
                if v is not None and v not in seen_set:
                    seen_set.add(v)
                    seen.append(v)
            by_alias[alias] = seen
        return by_alias

    async def _probe_node_filter(
        self,
        cur: psycopg.AsyncCursor,
        schema: str,
        table: str,
        alias: str,
        cond: str | None,
        meta: dict[str, dict[str, Any]],
    ) -> list[Any] | None:
        """Probe a single scan node's local Filter / Index Cond when join-wide probing isn't available."""
        if not cond or table not in meta:
            return None
        pk = meta[table]["pk"]
        await cur.execute("SAVEPOINT __dbsb_node_probe")
        try:
            q = (
                psql.SQL("SELECT {} FROM {}.{} AS {} WHERE ")
                .format(
                    psql.Identifier(pk),
                    psql.Identifier(schema),
                    psql.Identifier(table),
                    psql.Identifier(alias or table),
                )
                .as_string(cur)
                + cond
                + f" LIMIT {config.MAX_ROWS}"
            )
            await cur.execute(q)
            ids = [_json_val(r[0]) for r in await cur.fetchall() if r[0] is not None]
            await cur.execute("RELEASE SAVEPOINT __dbsb_node_probe")
            return ids
        except psycopg.Error:
            await cur.execute("ROLLBACK TO SAVEPOINT __dbsb_node_probe")
            await cur.execute("RELEASE SAVEPOINT __dbsb_node_probe")
            return None

    async def _walk_plan(
        self,
        cur: psycopg.AsyncCursor,
        schema: str,
        node: dict[str, Any],
        meta: dict[str, dict[str, Any]],
        all_pks_cache: dict[str, list[Any]],
        alias_hits: dict[str, list[Any]],
        analyze: bool,
        emit_touches: bool = True,
    ) -> tuple[list[ExecEvent], int]:
        """Walk an EXPLAIN JSON Plan tree bottom-up, returning (events, rows_examined)."""
        events: list[ExecEvent] = []
        examined = 0
        children = node.get("Plans") or []
        child_total_ms = 0.0

        for ch in children:
            # Skip internal Hash builder wrapper node as a separate step when right under Hash Join,
            # walking its children first so the scan appears before Hash Join (matching mock & mental model).
            if ch.get("Node Type") == "Hash" and node.get("Node Type") == "Hash Join":
                for sub in ch.get("Plans") or []:
                    sub_evs, sub_ex = await self._walk_plan(
                        cur, schema, sub, meta, all_pks_cache, alias_hits, analyze, emit_touches
                    )
                    events.extend(sub_evs)
                    examined += sub_ex
                if analyze:
                    child_total_ms += float(ch.get("Actual Total Time", 0.0)) * max(1, int(ch.get("Actual Loops", 1)))
                continue

            ch_evs, ch_ex = await self._walk_plan(
                cur, schema, ch, meta, all_pks_cache, alias_hits, analyze, emit_touches
            )
            events.extend(ch_evs)
            examined += ch_ex
            if analyze:
                child_total_ms += float(ch.get("Actual Total Time", 0.0)) * max(1, int(ch.get("Actual Loops", 1)))

        ntype = node.get("Node Type", "Step")
        loops = max(1, int(node.get("Actual Loops", 1))) if analyze else 1
        inclusive_ms = float(node.get("Actual Total Time", 0.0)) * loops if analyze else 0.0
        own_ms = round(max(0.0, inclusive_ms - child_total_ms), 4)
        rows = int(node.get("Actual Rows", 0)) * loops if analyze else int(node.get("Plan Rows", 0))
        removed = int(node.get("Rows Removed by Filter", 0)) * loops if analyze else 0
        idx_removed = int(node.get("Rows Removed by Index Recheck", 0)) * loops if analyze else 0

        rel = node.get("Relation Name")
        alias = node.get("Alias") or rel

        async def get_all_pks(t: str) -> list[Any]:
            if t not in all_pks_cache:
                all_pks_cache[t] = await self._table_all_pks(cur, schema, t, meta)
            return all_pks_cache[t]

        if ntype == "ModifyTable":
            # Handled directly by DML caller so locks/heap/WAL/triggers emit in exact order.
            return events, examined

        if ntype == "Seq Scan" and rel:
            all_ids = await get_all_pks(rel)
            total_n = len(all_ids)
            scanned = (rows + removed) if analyze else total_n
            examined += scanned
            filt = node.get("Filter")
            if filt:
                detail = f"Filter: {filt}  ·  {rows} of {total_n} rows matched"
            else:
                detail = f"Reads all {total_n} rows"
            events.append(Step(label=f"Seq Scan on {rel}", ms=own_ms, detail=detail))
            if emit_touches and analyze:
                events.append(Touch(kind="scan", target=rel, ids=all_ids))
                hits = alias_hits.get(alias or rel)
                if hits is None and filt:
                    hits = await self._probe_node_filter(cur, schema, rel, alias or rel, filt, meta)
                if hits is None and not filt:
                    hits = all_ids
                if hits:
                    events.append(Touch(kind="read", target=rel, ids=hits))
            return events, examined

        if ntype in ("Index Scan", "Index Only Scan") and rel:
            idx_name = node.get("Index Name", f"{rel}_idx")
            all_ids = await get_all_pks(rel)
            total_n = len(all_ids)
            scanned = rows + removed + idx_removed
            examined += scanned if analyze else rows
            cond = node.get("Index Cond")
            filt = node.get("Filter")
            parts: list[str] = []
            if cond:
                parts.append(f"Index Cond: {cond}")
            if filt:
                parts.append(f"Filter: {filt}")
            if ntype == "Index Only Scan":
                parts.append("index-only")
            parts.append(f"{rows} of {total_n} rows read")
            events.append(Step(label=f"Index Scan using {idx_name} on {rel}", ms=own_ms, detail="  ·  ".join(parts)))
            if emit_touches and analyze:
                hits = alias_hits.get(alias or rel)
                if hits is None:
                    comb = " AND ".join(x for x in (cond, filt) if x)
                    hits = await self._probe_node_filter(cur, schema, rel, alias or rel, comb or None, meta)
                if hits:
                    events.append(Touch(kind="read", target=rel, ids=hits))
            return events, examined

        if ntype == "Bitmap Heap Scan" and rel:
            all_ids = await get_all_pks(rel)
            total_n = len(all_ids)
            scanned = rows + removed + idx_removed
            examined += scanned if analyze else rows
            cond = node.get("Recheck Cond") or node.get("Filter")
            idx_name = next(
                (c.get("Index Name") for c in children if c.get("Index Name")),
                f"{rel}_idx",
            )
            detail = f"{f'Cond: {cond}  ·  ' if cond else ''}{rows} of {total_n} rows read"
            events.append(Step(label=f"Index Scan using {idx_name} on {rel}", ms=own_ms, detail=detail))
            if emit_touches and analyze:
                hits = alias_hits.get(alias or rel)
                if hits is None and cond:
                    hits = await self._probe_node_filter(cur, schema, rel, alias or rel, cond, meta)
                if hits:
                    events.append(Touch(kind="read", target=rel, ids=hits))
            return events, examined

        if ntype == "Bitmap Index Scan":
            # Merged into parent Bitmap Heap Scan step above
            return events, examined

        if ntype == "Hash Join":
            jtype = node.get("Join Type", "Inner")
            hcond = node.get("Hash Cond", "")
            detail = f"{jtype} Join{f' on {hcond}' if hcond else ''}"
            events.append(Step(label="Hash Join", ms=own_ms, detail=detail))
            return events, examined

        if ntype in ("Nested Loop", "Merge Join"):
            jtype = node.get("Join Type", "Inner")
            cond = node.get("Merge Cond") or node.get("Join Filter") or ""
            label = "Hash Join" if False else ntype
            detail = f"{jtype} Join{f' on {cond}' if cond else ''}  ·  {rows} rows"
            events.append(Step(label=label, ms=own_ms, detail=detail))
            return events, examined

        if ntype == "Aggregate":
            strat = node.get("Strategy", "")
            gkeys = node.get("Group Key") or []
            label = "HashAggregate" if strat == "Hashed" or gkeys else "HashAggregate"
            detail = f"Group Key: {', '.join(gkeys)}" if gkeys else "Aggregate across all matching rows"
            events.append(Step(label=label, ms=own_ms, detail=detail))
            return events, examined

        if ntype == "Sort":
            skeys = node.get("Sort Key") or []
            smethod = node.get("Sort Method")
            sspace = node.get("Sort Space Used")
            parts = []
            if smethod:
                parts.append(f"{smethod}{f' ({sspace} kB)' if sspace else ''}")
            if skeys:
                parts.append(f"Order: {', '.join(skeys)}")
            events.append(Step(label="Sort", ms=own_ms, detail="  ·  ".join(parts) or None))
            return events, examined

        if ntype == "Limit":
            events.append(Step(label=f"LIMIT ({rows} rows)", ms=own_ms))
            return events, examined

        if ntype in ("Materialize", "Memoize", "Result", "Subquery Scan", "CTE Scan", "Unique", "Append"):
            if ntype in ("Result", "Unique", "CTE Scan", "Append"):
                events.append(Step(label=ntype, ms=own_ms))
            return events, examined

        events.append(Step(label=ntype, ms=own_ms))
        return events, examined

    async def _run_select(
        self,
        conn: psycopg.AsyncConnection,
        cur: psycopg.AsyncCursor,
        schema: str,
        stmt: str,
        explain_only: bool,
        meta: dict[str, dict[str, Any]],
    ) -> tuple[list[ExecEvent], int, int, str, str | None]:
        events: list[ExecEvent] = []
        user_exp = re.match(r"^EXPLAIN(?P<opts>(?:\s*\([^)]*\)|\s+ANALYZE|\s+VERBOSE)*)\s+(?P<inner>[\s\S]+)$", stmt, re.I)
        inner_sql = stmt
        force_analyze = not explain_only
        if user_exp:
            inner_sql = user_exp.group("inner")
            opts = (user_exp.group("opts") or "").upper()
            force_analyze = "ANALYZE" in opts and not explain_only
            explain_only = not force_analyze

        exp_prefix = "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " if force_analyze else "EXPLAIN (FORMAT JSON) "
        t_exp0 = time.perf_counter()
        await cur.execute(exp_prefix + inner_sql)
        exp_row = await cur.fetchone()
        exp_wall_ms = round((time.perf_counter() - t_exp0) * 1000.0, 4)
        plan_doc = exp_row[0][0] if isinstance(exp_row[0], list) else json.loads(exp_row[0])[0]
        root = plan_doc["Plan"]
        plan_ms = round(float(plan_doc["Planning Time"]), 4) if "Planning Time" in plan_doc else exp_wall_ms

        refs = _table_refs(inner_sql)
        plan_detail = f"Planner chose join order: {' → '.join(t for t, _ in refs)}" if len(refs) > 1 else None
        events.append(Step(label="Parse and plan", ms=plan_ms, detail=plan_detail))

        all_pks_cache: dict[str, list[Any]] = {}
        alias_hits = (
            await self._probe_read_touches(cur, schema, inner_sql, meta)
            if force_analyze
            else {}
        )
        plan_evs, examined = await self._walk_plan(
            cur, schema, root, meta, all_pks_cache, alias_hits, analyze=force_analyze, emit_touches=force_analyze
        )
        events.extend(plan_evs)

        if explain_only:
            events.append(Step(label="Explain only: not executed", ms=0.0))
            locks = await self._read_locks_summary(cur, schema)
            return events, examined, 0, locks, "EXPLAIN shows the plan without running it."

        t0 = time.perf_counter()
        await cur.execute(inner_sql)
        fetch_ms = round((time.perf_counter() - t0) * 1000.0, 4)
        cols = [d.name for d in (cur.description or [])]
        raw_rows = await cur.fetchmany(config.MAX_ROWS + 1)
        truncated = len(raw_rows) > config.MAX_ROWS
        kept = raw_rows[: config.MAX_ROWS]
        rows_json = [[_json_val(v) for v in r] for r in kept]
        total_out = int(root.get("Actual Rows", len(kept))) if not truncated else max(int(root.get("Actual Rows", len(kept))), len(kept))

        locks = await self._read_locks_summary(cur, schema)
        ret_label = f"Return {len(rows_json)} row{'' if len(rows_json) == 1 else 's'}"
        ret_detail = f"Capped at {config.MAX_ROWS} rows" if truncated else None
        events.append(Step(label=ret_label, ms=fetch_ms, detail=ret_detail))
        events.append(Result(columns=cols, rows=rows_json))
        note = "Plain reads take no row locks. MVCC gives them a snapshot instead."
        return events, examined, total_out, locks, note

    async def _run_dml(
        self,
        conn: psycopg.AsyncConnection,
        cur: psycopg.AsyncCursor,
        schema: str,
        stmt: str,
        kw: str,
        explain_only: bool,
        in_explicit_tx: bool,
        meta: dict[str, dict[str, Any]],
    ) -> tuple[list[ExecEvent], int, int, str, str | None]:
        events: list[ExecEvent] = []

        if explain_only:
            t_p0 = time.perf_counter()
            await cur.execute("EXPLAIN (FORMAT JSON) " + stmt)
            exp_row = await cur.fetchone()
            exp_wall_ms = round((time.perf_counter() - t_p0) * 1000.0, 4)
            plan_doc = exp_row[0][0] if isinstance(exp_row[0], list) else json.loads(exp_row[0])[0]
            root = plan_doc["Plan"]
            p_ms = round(float(plan_doc["Planning Time"]), 4) if "Planning Time" in plan_doc else exp_wall_ms
            events.append(Step(label="Parse and plan", ms=p_ms))
            for ch in root.get("Plans") or []:
                ch_evs, ex = await self._walk_plan(cur, schema, ch, meta, {}, {}, analyze=False, emit_touches=False)
                events.extend(ch_evs)
            events.append(Step(label="Explain only: not executed", ms=0.0))
            return events, int(root.get("Plan Rows", 0)), 0, "none", "EXPLAIN planned the write without changing any rows."

        await cur.execute(psql.SQL("DELETE FROM {}.{}").format(psql.Identifier(schema), psql.Identifier(INTERNAL_CHANGE_TABLE)))

        has_returning = bool(re.search(r"\bRETURNING\b", stmt, re.I))
        returning_cols: list[str] = []
        returning_rows: list[list[Any]] = []

        if has_returning:
            # Plan first without ANALYZE, then execute directly to capture RETURNING rows
            t_p0 = time.perf_counter()
            await cur.execute("EXPLAIN (FORMAT JSON) " + stmt)
            exp_row = await cur.fetchone()
            plan_ms = round((time.perf_counter() - t_p0) * 1000.0, 4)
            plan_doc = exp_row[0][0] if isinstance(exp_row[0], list) else json.loads(exp_row[0])[0]
            root = self._modify_root(plan_doc["Plan"])
            t_e0 = time.perf_counter()
            await cur.execute(stmt)
            exec_ms = round((time.perf_counter() - t_e0) * 1000.0, 4)
            if cur.description:
                returning_cols = [d.name for d in cur.description]
                returning_rows = [[_json_val(v) for v in r] for r in await cur.fetchmany(config.MAX_ROWS)]
            triggers: list[dict[str, Any]] = []
            analyze_used = False
        else:
            await cur.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + stmt)
            exp_row = await cur.fetchone()
            plan_doc = exp_row[0][0] if isinstance(exp_row[0], list) else json.loads(exp_row[0])[0]
            root = self._modify_root(plan_doc["Plan"])
            plan_ms = round(float(plan_doc.get("Planning Time", 0.0)), 4)
            exec_ms = round(float(plan_doc.get("Execution Time", 0.0)), 4)
            triggers = plan_doc.get("Triggers") or []
            analyze_used = True

        # Read captured row changes from the AFTER ROW trigger
        await cur.execute(
            psql.SQL("SELECT op, tbl, old_row, new_row FROM {}.{} ORDER BY seq").format(
                psql.Identifier(schema), psql.Identifier(INTERNAL_CHANGE_TABLE)
            )
        )
        changes = await cur.fetchall()
        locks_live = await self._read_locks_summary(cur, schema)

        target_tbl = root.get("Relation Name") or (changes[0][1] if changes else None)
        tbl_meta = meta.get(target_tbl or "", {})
        pk_col = tbl_meta.get("pk", "id")

        changed_ids: list[Any] = []
        seen_ids: set[Any] = set()
        inserted_rows: list[dict[str, Any]] = []
        for op, tbl, old_r, new_r in changes:
            row_obj = new_r if op in ("INSERT", "UPDATE") else old_r
            if isinstance(row_obj, str):
                row_obj = json.loads(row_obj)
            if op == "INSERT" and isinstance(row_obj, dict):
                inserted_rows.append(row_obj)
            if isinstance(row_obj, dict) and pk_col in row_obj:
                val = _json_val(row_obj[pk_col])
                if val not in seen_ids:
                    seen_ids.add(val)
                    changed_ids.append(val)

        events.append(Step(label="Parse and plan", ms=plan_ms))

        # Child scan steps for UPDATE / DELETE / INSERT ... SELECT
        examined = 0
        child_ms_sum = 0.0
        all_pks_cache: dict[str, list[Any]] = {}
        alias_hits: dict[str, list[Any]] = {}
        if target_tbl and changed_ids:
            alias_hits[root.get("Alias") or target_tbl] = changed_ids
        for ch in root.get("Plans") or []:
            if ch.get("Node Type") == "Result" and kw == "INSERT":
                continue
            ch_evs, ch_ex = await self._walk_plan(
                cur, schema, ch, meta, all_pks_cache, alias_hits, analyze=analyze_used, emit_touches=analyze_used
            )
            events.extend(ch_evs)
            examined += ch_ex
            if analyze_used:
                child_ms_sum += float(ch.get("Actual Total Time", 0.0)) * max(1, int(ch.get("Actual Loops", 1)))

        # Trigger timings (exclude our own __dbsb_trg_* trigger from user-visible timing)
        fk_triggers = [
            t for t in triggers
            if not str(t.get("Trigger Name", "")).startswith("__dbsb_trg_")
        ]
        own_trg_ms = sum(
            float(t.get("Time", 0.0))
            for t in triggers
            if str(t.get("Trigger Name", "")).startswith("__dbsb_trg_")
        )
        modify_total = float(root.get("Actual Total Time", exec_ms)) if analyze_used else exec_ms
        heap_ms = round(max(0.0, modify_total - child_ms_sum - own_trg_ms), 4)

        commit_ms = 0.0
        if not in_explicit_tx:
            t_c0 = time.perf_counter()
            await conn.commit()
            commit_ms = round((time.perf_counter() - t_c0) * 1000.0, 4)

        snap = await self._snapshot_conn(conn, self._sandbox_of(schema))

        n = len(changed_ids)
        if kw == "INSERT" and target_tbl:
            # Foreign key checks reported by PostgreSQL RI_ConstraintTrigger_* triggers
            tbl_fks = [f for f in tbl_meta.get("fks", []) if f["table"] == target_tbl]
            for i, fk in enumerate(tbl_fks):
                matched_trg = next(
                    (t for t in fk_triggers if fk.get("name") and str(t.get("Constraint Name", "")) == fk["name"]),
                    fk_triggers[i] if i < len(fk_triggers) else None,
                )
                has_fk_time = matched_trg is not None and "Time" in matched_trg
                fk_ms = round(float(matched_trg["Time"]), 4) if has_fk_time else 0.0
                ref_ids = list({
                    _json_val(r.get(fk["column"]))
                    for r in inserted_rows
                    if r.get(fk["column"]) is not None
                })
                fk_detail = f"Index lookup on {fk['ref_table']}_pkey"
                if not has_fk_time:
                    fk_detail += " · timed with the heap insert below"
                events.append(Step(
                    label=f"Foreign key check: {fk['column']} → {fk['ref_table']}.{fk['ref_column']}",
                    ms=fk_ms,
                    detail=fk_detail,
                ))
                if ref_ids:
                    events.append(Touch(kind="read", target=fk["ref_table"], ids=ref_ids))

            events.append(Step(
                label=f"Insert {n} row{'' if n == 1 else 's'} into heap",
                ms=heap_ms,
                detail="New tuple with xmin = this transaction (includes B-tree index updates)",
            ))
            events.append(Data(data=snap))
            if changed_ids:
                events.append(Touch(kind="write", target=target_tbl, ids=changed_ids))
            for ix in tbl_meta.get("indexes", []):
                events.append(Step(
                    label=f"Insert into index {ix['name']}",
                    ms=0.0,
                    detail=f"Timed with Insert {n} row{'' if n == 1 else 's'} into heap above",
                ))
            if not in_explicit_tx:
                events.append(Step(
                    label="Write WAL record, fsync, commit",
                    ms=commit_ms,
                    detail="Most of the time is the disk flush that makes the commit durable",
                ))
            if returning_cols:
                events.append(Result(columns=returning_cols, rows=returning_rows))
            note = "Durability costs the most here: commit waits for the WAL flush."
            return events, examined, n, locks_live, note

        if kw == "UPDATE" and target_tbl:
            if n == 0:
                events.append(Step(label="No rows matched, nothing to update", ms=heap_ms))
                return events, examined, 0, locks_live, None
            events.append(Step(
                label=f"Lock {n} row{'' if n == 1 else 's'} (FOR NO KEY UPDATE)",
                ms=0.0,
                detail="Timed with Write new row versions below; other writers to these rows wait until commit",
            ))
            events.append(Touch(kind="lock", target=target_tbl, ids=changed_ids, by="you"))
            events.append(Step(
                label="Write new row versions (MVCC)",
                ms=heap_ms,
                detail="Old version gets xmax set; readers keep seeing it until commit",
            ))
            events.append(Data(data=snap))
            events.append(Touch(kind="update", target=target_tbl, ids=changed_ids))
            if not in_explicit_tx:
                events.append(Step(label="Write WAL record, fsync, commit", ms=commit_ms))
                events.append(Release(target=target_tbl, ids=changed_ids))
            if returning_cols:
                events.append(Result(columns=returning_cols, rows=returning_rows))
            locks_desc = f"{n} row lock{'' if n == 1 else 's'}, held until commit ({locks_live})"
            return events, examined, n, locks_desc, "UPDATE never overwrites in place: it writes a new row version."

        if kw == "DELETE" and target_tbl:
            if n == 0:
                events.append(Step(label="No rows matched", ms=heap_ms))
                return events, examined, 0, locks_live, None
            events.append(Step(
                label=f"Lock {n} row{'' if n == 1 else 's'} (FOR UPDATE)",
                ms=0.0,
                detail="Timed with Mark rows deleted below",
            ))
            events.append(Touch(kind="lock", target=target_tbl, ids=changed_ids, by="you"))
            ref_fks = [f for f in tbl_meta.get("fks", []) if f["ref_table"] == target_tbl]
            for i, fk in enumerate(ref_fks):
                matched_trg = next(
                    (t for t in fk_triggers if fk.get("name") and str(t.get("Constraint Name", "")) == fk["name"]),
                    fk_triggers[i] if i < len(fk_triggers) else None,
                )
                has_fk_time = matched_trg is not None and "Time" in matched_trg
                fk_ms = round(float(matched_trg["Time"]), 4) if has_fk_time else 0.0
                events.append(Step(
                    label=f"Foreign key check from {fk['table']}.{fk['column']}",
                    ms=fk_ms,
                    detail=None if has_fk_time else "Timed with Mark rows deleted below",
                ))
            events.append(Step(
                label="Mark rows deleted (set xmax)",
                ms=heap_ms,
                detail="The space is reclaimed later by VACUUM",
            ))
            events.append(Touch(kind="delete", target=target_tbl, ids=changed_ids))
            if not in_explicit_tx:
                events.append(Step(label="Write WAL record, fsync, commit", ms=commit_ms))
                events.append(Release(target=target_tbl, ids=changed_ids))
            events.append(Data(data=snap))
            if returning_cols:
                events.append(Result(columns=returning_cols, rows=returning_rows))
            locks_desc = f"{n} row lock{'' if n == 1 else 's'} until commit ({locks_live})"
            return events, examined, n, locks_desc, None

        return events, examined, n, locks_live, None

    async def _failed_dml_steps(
        self,
        conn: psycopg.AsyncConnection,
        sandbox: str,
        schema: str,
        stmt: str,
        kw: str,
        err: psycopg.Error,
        failed_ms: float,
    ) -> list[ExecEvent]:
        """When an UPDATE or DELETE fails a CHECK or FK constraint, emit the real scan/lock steps before rollback."""
        evs: list[ExecEvent] = []
        sqlstate = getattr(err, "sqlstate", "") or ""
        # 23514 = check_violation, 23503 = foreign_key_violation
        if kw not in ("UPDATE", "DELETE") or sqlstate not in ("23514", "23503"):
            return evs
        try:
            async with conn.cursor() as cur:
                await self._set_session(cur, schema)
                meta = await self._catalog(cur, schema)
                await cur.execute("EXPLAIN (FORMAT JSON) " + stmt)
                exp_row = await cur.fetchone()
                plan_doc = exp_row[0][0] if isinstance(exp_row[0], list) else json.loads(exp_row[0])[0]
                root = plan_doc["Plan"]
                tbl = root.get("Relation Name")
                if not tbl or tbl not in meta:
                    await conn.rollback()
                    return []
                m_where = re.search(r"\bWHERE\s+([\s\S]+?)(?:\bRETURNING\b|$)", stmt, re.I)
                where_sql = m_where.group(1).strip() if m_where else None
                ids = await self._probe_node_filter(cur, schema, tbl, root.get("Alias") or tbl, where_sql, meta)
                if ids is None and not where_sql:
                    ids = await self._table_all_pks(cur, schema, tbl, meta)
                ids = ids or []

                evs.append(Step(label="Parse and plan", ms=0.0, detail="Timed with the failed statement below"))
                for ch in root.get("Plans") or []:
                    ch_evs, _ = await self._walk_plan(cur, schema, ch, meta, {}, {root.get("Alias") or tbl: ids}, analyze=False, emit_touches=False)
                    for ce in ch_evs:
                        if isinstance(ce, Step):
                            ce.ms = 0.0
                            ce.detail = f"{ce.detail}  ·  timed with the failed statement below" if ce.detail else "Timed with the failed statement below"
                        evs.append(ce)
                if ids:
                    evs.append(Touch(kind="read", target=tbl, ids=ids))
                    lock_mode = "FOR NO KEY UPDATE" if kw == "UPDATE" else "FOR UPDATE"
                    evs.append(Step(
                        label=f"Lock {len(ids)} row{'' if len(ids) == 1 else 's'} ({lock_mode})",
                        ms=0.0,
                        detail="Timed with the failed statement below",
                    ))
                    evs.append(Touch(kind="lock", target=tbl, ids=ids, by="you"))
                    if sqlstate == "23514":
                        evs.append(Step(
                            label="Check constraint failed, roll back",
                            ms=failed_ms,
                            detail="Measured time for the failed statement; new row versions discarded and locks released",
                        ))
                    elif sqlstate == "23503" and kw == "DELETE":
                        ref_fks = [f for f in meta[tbl].get("fks", []) if f["ref_table"] == tbl]
                        fk_results: list[tuple[dict[str, str], list[Any]]] = []
                        for fk in ref_fks:
                            rids: list[Any] = []
                            ref_pk = meta.get(fk["table"], {}).get("pk")
                            if ref_pk:
                                await cur.execute(
                                    psql.SQL("SELECT {} FROM {}.{} WHERE {} = ANY(%s) LIMIT 50").format(
                                        psql.Identifier(ref_pk),
                                        psql.Identifier(schema),
                                        psql.Identifier(fk["table"]),
                                        psql.Identifier(fk["column"]),
                                    ),
                                    (ids,),
                                )
                                rids = [_json_val(r[0]) for r in await cur.fetchall()]
                            fk_results.append((fk, rids))
                        fail_idx = next(
                            (i for i, (_, rids) in enumerate(fk_results) if rids),
                            len(fk_results) - 1,
                        )
                        for i, (fk, rids) in enumerate(fk_results):
                            is_fail = i == fail_idx
                            evs.append(Step(
                                label=f"Foreign key check from {fk['table']}.{fk['column']}",
                                ms=failed_ms if is_fail else 0.0,
                                detail=(
                                    "Measured time for the failed statement; referencing rows blocked the delete"
                                    if is_fail
                                    else "Timed with the failed foreign key check below"
                                ),
                            ))
                            if rids:
                                evs.append(Touch(kind="read", target=fk["table"], ids=rids))
                    evs.append(Release(target=tbl, ids=ids))
            await conn.rollback()
        except Exception:
            await conn.rollback()
            return []
        return evs

    async def _run_ddl(
        self,
        conn: psycopg.AsyncConnection,
        cur: psycopg.AsyncCursor,
        sandbox: str,
        schema: str,
        stmt: str,
        in_explicit_tx: bool,
        meta: dict[str, dict[str, Any]],
    ) -> tuple[list[ExecEvent], int, int, str, str | None]:
        events: list[ExecEvent] = []
        s_clean = self_strip_comments_check(stmt)

        m_ci = re.match(
            r"^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(\w+)?\s*ON\s+(\w+)",
            s_clean,
            re.I,
        )
        if m_ci:
            idx_name_hint, tbl = m_ci.group(1), m_ci.group(2)
            all_ids = await self._table_all_pks(cur, schema, tbl, meta) if tbl in meta else []
            t0 = time.perf_counter()
            await cur.execute(stmt)
            locks = await self._read_locks_summary(cur, schema)
            if not in_explicit_tx:
                await conn.commit()
            build_ms = round((time.perf_counter() - t0) * 1000.0, 4)
            await cur.execute(psql.SQL("ANALYZE {}.{}").format(psql.Identifier(schema), psql.Identifier(tbl)))
            if not in_explicit_tx:
                await conn.commit()
            new_meta = await self._catalog(cur, schema)
            idx_name = idx_name_hint
            if not idx_name and tbl in new_meta:
                old_names = {i["name"] for i in meta.get(tbl, {}).get("indexes", [])}
                added = [i["name"] for i in new_meta[tbl]["indexes"] if i["name"] not in old_names]
                idx_name = added[0] if added else f"{tbl}_idx"
            events.append(Step(
                label=f"Scan {tbl} to collect keys",
                ms=0.0,
                detail="Timed with Sort keys and build B-tree below",
            ))
            if all_ids:
                events.append(Touch(kind="scan", target=tbl, ids=all_ids))
            events.append(Step(
                label=f"Sort keys and build B-tree {idx_name}",
                ms=build_ms,
                detail="Takes a SHARE lock: reads continue, writes wait",
            ))
            events.append(Data(data=await self._snapshot_conn(conn, sandbox)))
            return (
                events,
                len(all_ids),
                0,
                locks if locks != "none" else "ShareLock on table while building",
                "Use CREATE INDEX CONCURRENTLY in production to avoid blocking writes.",
            )

        m_di = re.match(r"^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(\w+)", s_clean, re.I)
        if m_di:
            name = m_di.group(1)
            t0 = time.perf_counter()
            await cur.execute(stmt)
            locks = await self._read_locks_summary(cur, schema)
            if not in_explicit_tx:
                await conn.commit()
            ms = round((time.perf_counter() - t0) * 1000.0, 4)
            events.append(Step(label=f"Drop index {name}", ms=ms))
            events.append(Data(data=await self._snapshot_conn(conn, sandbox)))
            return events, 0, 0, locks if locks != "none" else "AccessExclusiveLock on index", None

        m_ct = re.match(r"^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)", s_clean, re.I)
        if m_ct:
            name = m_ct.group(1)
            t0 = time.perf_counter()
            await cur.execute(stmt)
            await self._attach_triggers(cur, schema)
            locks = await self._read_locks_summary(cur, schema)
            if not in_explicit_tx:
                await conn.commit()
            ms = round((time.perf_counter() - t0) * 1000.0, 4)
            events.append(Step(
                label=f"Create table {name}",
                ms=ms,
                detail="Writes catalog rows and a new empty heap file",
            ))
            events.append(Data(data=await self._snapshot_conn(conn, sandbox)))
            return events, 0, 0, locks, None

        m_dt = re.match(r"^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(\w+)", s_clean, re.I)
        if m_dt:
            name = m_dt.group(1)
            t0 = time.perf_counter()
            await cur.execute(stmt)
            locks = await self._read_locks_summary(cur, schema)
            if not in_explicit_tx:
                await conn.commit()
            ms = round((time.perf_counter() - t0) * 1000.0, 4)
            events.append(Step(label=f"Drop table {name}", ms=ms))
            events.append(Data(data=await self._snapshot_conn(conn, sandbox)))
            return events, 0, 0, locks if locks != "none" else "AccessExclusiveLock on table", None

        # Generic DDL (ALTER TABLE, TRUNCATE, etc.)
        t0 = time.perf_counter()
        await cur.execute(stmt)
        await self._attach_triggers(cur, schema)
        locks = await self._read_locks_summary(cur, schema)
        if not in_explicit_tx:
            await conn.commit()
        ms = round((time.perf_counter() - t0) * 1000.0, 4)
        label = " ".join(s_clean.split()[:3])
        events.append(Step(label=label, ms=ms))
        events.append(Data(data=await self._snapshot_conn(conn, sandbox)))
        return events, 0, 0, locks, None

    async def execute(self, sandbox: str, query: str, explain_only: bool = False) -> AsyncIterator[ExecEvent]:
        stmts = split_sql(query)
        if not stmts:
            yield Error(message="Nothing to run. Type a query first.")
            return

        schema = self._schema(sandbox)
        async with await self._open(autocommit=False) as conn:
            await self._ensure_schema(conn, sandbox)
            await conn.rollback()  # start clean

            total_examined = 0
            total_out = 0
            last_locks = "none"
            last_note: str | None = None
            in_explicit_tx = False
            held_releases: list[tuple[str, list[Any]]] = []

            try:
                for idx, (stmt, _) in enumerate(stmts):
                    unsafe = _check_safe(stmt, schema)
                    if unsafe:
                        await conn.rollback()
                        yield Error(message=unsafe)
                        yield Data(data=await self._snapshot_conn(conn, sandbox))
                        return

                    kw = _first_keyword(stmt)

                    # Transaction control statements
                    if kw in ("BEGIN", "START"):
                        if len(stmts) == 1:
                            yield Step(
                                label=f"{kw}: the sandbox runs each statement in its own transaction",
                                ms=0.0,
                                detail="Not sent separately; use the Concurrency lab to hold a transaction open across statements.",
                            )
                            continue
                        in_explicit_tx = True
                        t0 = time.perf_counter()
                        async with conn.cursor() as cur:
                            await self._set_session(cur, schema)
                        ms = round((time.perf_counter() - t0) * 1000.0, 4)
                        yield Step(label="BEGIN transaction", ms=ms, detail="Changes stay private until COMMIT")
                        continue

                    if kw in ("COMMIT", "END"):
                        if not in_explicit_tx and len(stmts) == 1:
                            yield Step(
                                label=f"{kw}: the sandbox runs each statement in its own transaction",
                                ms=0.0,
                                detail="Not sent separately; use the Concurrency lab to hold a transaction open across statements.",
                            )
                            continue
                        t0 = time.perf_counter()
                        await conn.commit()
                        ms = round((time.perf_counter() - t0) * 1000.0, 4)
                        in_explicit_tx = False
                        yield Step(
                            label="Write WAL record, fsync, commit",
                            ms=ms,
                            detail="All statements in the transaction commit atomically",
                        )
                        for tbl, rids in held_releases:
                            yield Release(target=tbl, ids=rids)
                        held_releases.clear()
                        yield Data(data=await self._snapshot_conn(conn, sandbox))
                        continue

                    if kw in ("ROLLBACK", "ABORT"):
                        if not in_explicit_tx and len(stmts) == 1:
                            yield Step(
                                label=f"{kw}: the sandbox runs each statement in its own transaction",
                                ms=0.0,
                                detail="Not sent separately; use the Concurrency lab to hold a transaction open across statements.",
                            )
                            continue
                        t0 = time.perf_counter()
                        await conn.rollback()
                        ms = round((time.perf_counter() - t0) * 1000.0, 4)
                        in_explicit_tx = False
                        yield Step(label="ROLLBACK transaction", ms=ms, detail="All uncommitted changes discarded")
                        for tbl, rids in held_releases:
                            yield Release(target=tbl, ids=rids)
                        held_releases.clear()
                        yield Data(data=await self._snapshot_conn(conn, sandbox))
                        continue

                    async with conn.cursor() as cur:
                        await self._set_session(cur, schema)
                        meta = await self._catalog(cur, schema)

                        eff_kw = kw
                        if kw == "WITH":
                            # Determine whether a CTE terminates in SELECT or INSERT/UPDATE/DELETE
                            tail_m = list(re.finditer(r"\b(SELECT|INSERT|UPDATE|DELETE)\b", stmt, re.I))
                            eff_kw = "SELECT"
                            # Walk top-level keyword after CTE definitions
                            d = 0
                            sq = False
                            for pos, ch in enumerate(stmt):
                                if ch == "'":
                                    sq = not sq
                                elif not sq:
                                    if ch == "(":
                                        d += 1
                                    elif ch == ")":
                                        d = max(0, d - 1)
                                    elif d == 0 and pos > 4:
                                        km = re.match(r"^(SELECT|INSERT|UPDATE|DELETE)\b", stmt[pos:], re.I)
                                        if km:
                                            eff_kw = km.group(1).upper()
                                            break

                        t_stmt0 = time.perf_counter()
                        try:
                            if eff_kw in ("SELECT", "EXPLAIN", "VALUES", "TABLE"):
                                evs, ex, out, locks, note = await self._run_select(
                                    conn, cur, schema, stmt, explain_only, meta
                                )
                                if not in_explicit_tx:
                                    await conn.commit()
                            elif eff_kw in ("INSERT", "UPDATE", "DELETE"):
                                evs, ex, out, locks, note = await self._run_dml(
                                    conn, cur, schema, stmt, eff_kw, explain_only, in_explicit_tx, meta
                                )
                                if in_explicit_tx:
                                    for e in evs:
                                        if isinstance(e, Touch) and e.kind == "lock":
                                            held_releases.append((e.target, list(e.ids)))
                            else:
                                if explain_only:
                                    yield Error(message=f"EXPLAIN is not supported for {kw} statements.")
                                    await conn.rollback()
                                    return
                                evs, ex, out, locks, note = await self._run_ddl(
                                    conn, cur, sandbox, schema, stmt, in_explicit_tx, meta
                                )
                        except psycopg.Error as e:
                            await conn.rollback()
                            failed_ms = round((time.perf_counter() - t_stmt0) * 1000.0, 4)
                            in_explicit_tx = False
                            pre_evs = await self._failed_dml_steps(conn, sandbox, schema, stmt, eff_kw, e, failed_ms)
                            for pe in pre_evs:
                                yield pe
                            for tbl, rids in held_releases:
                                yield Release(target=tbl, ids=rids)
                            held_releases.clear()
                            yield Error(message=_clean_pg_error(e))
                            yield Data(data=await self._snapshot_conn(conn, sandbox))
                            return

                        for ev in evs:
                            yield ev
                        total_examined += ex
                        total_out += out
                        if locks and locks != "none":
                            last_locks = locks
                        if note:
                            last_note = note

                if in_explicit_tx:
                    # Commit an unclosed explicit BEGIN batch at end of request
                    t0 = time.perf_counter()
                    await conn.commit()
                    ms = round((time.perf_counter() - t0) * 1000.0, 4)
                    yield Step(label="Write WAL record, fsync, commit", ms=ms)
                    for tbl, rids in held_releases:
                        yield Release(target=tbl, ids=rids)
                    yield Data(data=await self._snapshot_conn(conn, sandbox))

                yield Done(
                    rowsExamined=total_examined,
                    rowsOut=total_out,
                    locks=last_locks,
                    note=last_note,
                )
            except Exception as e:
                await conn.rollback()
                yield Error(message=_clean_pg_error(e))
                yield Data(data=await self._snapshot_conn(conn, sandbox))


def sandbox_from_schema(schema: str) -> str:
    return schema[3:] if schema.startswith("sb_") else schema


adapter = PostgresAdapter()
