# DB Sandbox

A hands-on learning app for database internals and query languages. Run queries against real databases (or built-in in-browser engines) and watch what happens step by step: which rows, documents, keys, or nodes are scanned, read, written, or locked, how long each step takes, and what it means in plain words.

## What's inside

- **Learn** — 10 database types (with short video clips) and 10 query languages with runnable examples.
- **Sandbox** — Interactive workbench for **PostgreSQL**, **MongoDB**, **Redis** (including Lua scripting), and **Neo4j**:
  - Live data stage showing scanned, read, inserted, updated, deleted, and locked records with foreign-key and reference connectors.
  - Monaco editor with engine-specific autocomplete, hover info, and live validation squiggles.
  - Tabbed inspection: **In plain words**, **Plan and timings** (with adjustable replay speed), **Result**, and an **Explain this run** tutor.
- **Interactive labs**
  - **Concurrency** — Side-by-side transactions (`T1` / `T2`) showing `SELECT ... FOR UPDATE`, lock waits, and deadlocks.
  - **Isolation** — Full anomaly matrix across `READ COMMITTED`, `REPEATABLE READ`, and `SERIALIZABLE`.
  - **Index lab** — Compare sequential scans, B-tree index scans, and write overhead on up to 1M rows.
  - **MVCC** — Inspect PostgreSQL heap tuples, transaction snapshots, and `VACUUM`.
  - **Crash & recovery** — Track WAL insert/flush LSNs, checkpoints, and real container crash recovery.
  - **CDC** — PostgreSQL logical replication slots, `ROLLBACK` vs WAL behavior, and streaming through Redis Streams into MongoDB.
- **Challenges & Compare** — Guided practice challenges with an AI/rule-based tutor (**Explain my query**) and side-by-side comparisons across engines.
- **Themes** — 6 dark color palettes and a light mode toggle.

## Quick start

### Option 1: Browser-only mode (no Docker required)

Runs immediately using in-browser mock engines (`alasql`, Mongo/Redis/Neo4j simulators, and `fengari-web` for Lua):

```bash
cd frontend
npm install
npm run dev
```

Open [http://localhost:5173](http://localhost:5173).

### Option 2: Live databases (Docker + FastAPI)

Runs every query and lab against real database containers using real execution plans, timings, locks, change streams, and WAL signals.

**Prerequisites:** Docker Desktop, [uv](https://docs.astral.sh/uv/) (Python 3.12), and Node.js 18+.

1. **Start the database containers** (non-standard host ports so they don't clash with local installs):
   ```bash
   docker compose --profile core up -d --wait
   ```
   | Engine | Image | Host port(s) |
   | --- | --- | --- |
   | PostgreSQL | `postgres:17` | `54320` |
   | MongoDB | `mongo:8.0` (`rs0`) | `27018` |
   | Redis | `redis:7.4` | `63790` |
   | Neo4j | `neo4j:5.26-community` | `7475` (HTTP), `7688` (Bolt) |

2. **Start the FastAPI backend:**
   ```bash
   cd backend
   uv run uvicorn app.main:app --reload --port 8000
   ```

3. **Start the frontend in live mode:**
   ```bash
   cd frontend
   npm install
   VITE_BACKEND=live npm run dev
   ```

Open [http://localhost:5173](http://localhost:5173).

To stop the containers when you're done:
```bash
docker compose --profile core down
```

## Optional: AI tutor

**Explain my query** (Challenges) and **Explain this run** (Sandbox) call Claude via `/api/tutor/explain` when running in live mode. Without credentials, the UI automatically falls back to its built-in rule-based explanations.

To enable live Claude responses, either run `ant auth login` or create `backend/.env` (gitignored):

```env
ANTHROPIC_API_KEY=sk-ant-...
```

Then restart the backend server. You can verify status at `GET http://localhost:8000/api/tutor/status`.

## Project structure

```text
frontend/              React 18 + Vite + TypeScript + SCSS modules
  src/screens/         Learn, Sandbox, Concurrency, Isolation, IndexLab, Mvcc, Durability, Cdc, Challenges, Compare
  src/data/            API layer (mock by default; VITE_BACKEND=live -> FastAPI)
  src/exec/            Execution plan panel and plain-language narration
  src/editor/          Locally bundled Monaco editor and engine IntelliSense
backend/               FastAPI + Python 3.12 (uv)
  app/contract.py      Shared ExecEvent wire contract (mirrors frontend/src/types.ts)
  app/adapters/        Real engine adapters: postgres.py, mongo.py, redis_kv.py, neo4j_graph.py
  app/                 Lab routers (concurrency, index_lab, mvcc, durability, cdc) and tutor.py
docker-compose.yml     Core 4-engine container stack with capped memory
docs/                  HANDOFF.md (project status) and BACKLOG.md (parked ideas)
```

## Useful commands

```bash
# Type-check the frontend
cd frontend && npm run typecheck

# Build standalone single-file HTML bundle (outputs to frontend/dist-single/)
cd frontend && npm run build:single

# Run backend tests (skips engines whose containers are not running)
cd backend && uv run pytest -q
```
