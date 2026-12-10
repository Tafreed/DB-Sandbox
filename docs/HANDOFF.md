# Handoff: where things stand

This file is shared by every agent working on the project (Claude Code and Gemini in Antigravity). It is the only place that state crosses between them. Neither agent can see the other's memory or chats.

## Protocol (both agents)
1. **Start:**
   - Read `AGENTS.md`, then this file.
   - Run `git status` and `git log --oneline -5`.
   - Uncommitted changes you didn't make belong to the other agent or a parallel session. Leave them alone unless the log says they're finished.
2. **While working:**
   - Don't edit files listed under "In progress" below.
   - Keep the contract (`backend/app/contract.py` ↔ `frontend/src/types.ts`) in sync.
   - Before stopping, run the checks: `cd frontend && npx tsc --noEmit` and `cd backend && uv run pytest -q`.
3. **Stop** (do this before credits run out, not after):
   - Add one entry at the top of the Session log below: date, agent, what changed, what's unfinished.
   - Update "In progress" and "Next".
   - Commit everything you changed with a message starting `[claude]` or `[gemini]`.
4. **Something only the other agent can do:** put it in "Next" with an owner tag, for example "(Claude: republish the artifact)".

## Session log (newest first)
- **2026-12-10 · Claude:**
  - Built the mock UI, the Learn tab and the backend foundation (commit `945f14a`).
  - Started 5 parallel Claude sessions for the real backend (see "In progress"). They write without committing, so their work shows up as uncommitted changes.
  - Moved the project guide to `AGENTS.md`, shared with Gemini.

## Done
- **Milestone 0: the mock web app** (`frontend/`) is complete and works with no backend:
  - Learn tab (video clips per database type, examples for 10 query languages)
  - Sandbox (4 engines, Monaco autocomplete and diagnostics, "In plain words" narration, Redis Lua)
  - Labs: concurrency, isolation, index, MVCC, crash/recovery, CDC
  - Challenges with a tutor, and engine compare
  - Published privately at https://claude.ai/artifact/DkHo4fMJHAaRwni7KtizSm
- **Backend foundation** (`backend/`):
  - `app/contract.py` (ExecEvent models + EngineAdapter protocol)
  - `app/main.py` (REST + WebSocket API that auto-loads adapters and optional routers)
  - `app/config.py`
  - `tests/conftest.py` helpers
  - `docker-compose.yml` profile `core`, with the 4 engines and capped memory

## In progress: parallel sessions started 2026-12-10
They all work in this same folder, each only in its own files, and commit nothing.

| Session | Owns | Done when |
|---|---|---|
| Postgres adapter | `backend/app/adapters/postgres.py`, `backend/tests/test_postgres.py` | Every SQL preset and every Learn SQL example from the mock runs live, with plan steps and real timings from EXPLAIN ANALYZE. Touches come from real row ids; write ids come from a change trigger. Validate uses PREPARE. Tests pass. |
| Mongo + Redis adapters | `backend/app/adapters/mongo.py`, `backend/app/adapters/redis_kv.py`, `backend/tests/test_mongo.py`, `backend/tests/test_redis.py` | The mock's presets and Learn examples run live. Mongo steps come from `explain('executionStats')`. Redis runs real commands and EVAL, with touches from keyspace notifications. |
| Neo4j adapter | `backend/app/adapters/neo4j_graph.py`, `backend/tests/test_neo4j.py` | Cypher presets and Learn examples run live, with steps from PROFILE and touches from returned ids plus a before/after diff. |
| Concurrency backend | `backend/app/concurrency.py`, `backend/tests/test_concurrency.py` | Real T1/T2 Postgres sessions with step/commit/rollback, lock waits read from `pg_locks`/`pg_blocking_pids`, and deadlock and serialization errors from Postgres itself. The isolation matrix reproduces with real runs. |
| Frontend live mode | `frontend/src/data/api.ts`, new `frontend/src/data/live.ts`, plus the minimal store and editor changes that async needs | `VITE_BACKEND=live` runs the Sandbox against the API. Validation and intellisense use live data. Mock mode and `npm run build:single` still work. |

To see their state:
- **Claude:** check each session in the sidebar.
- **Any agent:** run `git status` and `ls backend/app/adapters`. A file is finished when a log entry says so, or when its tests pass.
- **Gemini:** if these sessions have clearly stopped (no changes for a long time) and their work is incomplete, take over the unfinished pieces using the "Done when" column, and say so in the log.

## Next, after the sessions land
1. **Integration pass:**
   - Run `docker compose --profile core up -d --wait`, then `uv run pytest`.
   - Run the UI in live mode and click every preset on every engine.
   - Make the Concurrency and Isolation screens use the live `/api/concurrency` endpoints when `VITE_BACKEND=live`.
2. Commit the finished session work, following the protocol.
3. **Labs on real engines:**
   - Index lab: scale slider with real `generate_series` data.
   - MVCC: real `xmin`/`xmax`/`ctid` + `pageinspect`.
   - Crash lab: Docker SDK kill/restart of the postgres container.
   - CDC level 1: logical decoding slot, Mongo change streams, Redis Streams.
4. **AI tutor:** Anthropic SDK on the backend. Load the `claude-api` skill first for model ids.
5. **Parked in `docs/BACKLOG.md`:** query-language video series, replication and sharding labs, phase 2 and 3 engines.

## Gotchas learned so far
- **CSS class names:** Monaco uses `.main` inside its suggest widget, so never name a global CSS class `.main`.
- **fengari:** the Node build breaks in browsers. Use `fengari-web`, plus `define process.env.FENGARICONF` in vite.config.ts.
- **Vite scanning:** Vite scanned `dist-single/index.html` for deps. `optimizeDeps.entries: ['index.html']` fixes it.
- **Artifact host:** it rejects raw U+FFFD in HTML. `scripts/fix-single.mjs` escapes it after the build.
- **Browser pane:** it isn't signed in to claude.ai, so the published artifact can't be opened there. Test locally.
- **System Python is 3.9.** The backend uses uv with Python 3.12.
