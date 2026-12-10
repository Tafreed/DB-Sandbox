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
- **2026-12-10 · Gemini:**
  - Took over after Claude's 5 parallel sessions stopped (`mongo.py`, `neo4j_graph.py`, `concurrency.py`, and frontend live Sandbox wiring were finished on disk; `postgres.py` and `redis_kv.py` had not been written yet).
  - Built `backend/app/adapters/postgres.py` (`EXPLAIN (ANALYZE, FORMAT JSON)` leaf-first plan walking, `AFTER ROW` PL/pgSQL change trigger into `__dbsb_changes` for write/update/delete touches, `pg_locks` inspection, and `PREPARE` validation) and `backend/app/adapters/redis_kv.py` (`sb:<sandbox>:` key isolation, `SLOWLOG` microsecond timings, `KEA` keyspace notifications, and `MONITOR` `[0 lua]` inner `redis.call()` tracing for `EVAL`/`EVALSHA`).
  - Wired `frontend/src/screens/Concurrency.tsx`, `frontend/src/screens/Isolation.tsx`, and `frontend/src/data/live.ts` to `/api/concurrency` when `VITE_BACKEND=live`, keeping mock mode and `npm run build:single` intact.
  - Parked the backend `pytest` test suite in `docs/BACKLOG.md` per user request.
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
- **Milestone 1: live backend + frontend live mode**:
  - Live engine adapters: `postgres.py`, `mongo.py`, `redis_kv.py`, `neo4j_graph.py`
  - Live concurrency and isolation router: `app/concurrency.py` (`/api/concurrency/labs` and `/api/concurrency/isolation-matrix`)
  - Frontend `VITE_BACKEND=live` mode (`frontend/src/data/api.ts`, `frontend/src/data/live.ts`, `frontend/src/editor/schema.ts`, Sandbox, Concurrency, and Isolation screens)

## In progress
None — all 5 parallel backend/live-mode sessions have landed and been committed.

## Next
1. **Manual UI walkthrough in live mode:**
   - Start backend (`cd backend && uv run uvicorn app.main:app --reload --port 8000`) and UI (`cd frontend && VITE_BACKEND=live npm run dev`), then exercise Sandbox presets and the Concurrency / Isolation labs.
   - (Claude: republish the single-file artifact if needed.)
2. **Labs on real engines:**
   - Index lab: scale slider with real `generate_series` data.
   - MVCC: real `xmin`/`xmax`/`ctid` + `pageinspect`.
   - Crash lab: Docker SDK kill/restart of the postgres container.
   - CDC level 1: logical decoding slot, Mongo change streams, Redis Streams.
3. **AI tutor:** Anthropic SDK on the backend. Load the `claude-api` skill first for model ids.
4. **Parked in `docs/BACKLOG.md`:** backend live test suite, query-language video series, replication and sharding labs, phase 2 and 3 engines.

## Gotchas learned so far
- **CSS class names:** Monaco uses `.main` inside its suggest widget, so never name a global CSS class `.main`.
- **fengari:** the Node build breaks in browsers. Use `fengari-web`, plus `define process.env.FENGARICONF` in vite.config.ts.
- **Vite scanning:** Vite scanned `dist-single/index.html` for deps. `optimizeDeps.entries: ['index.html']` fixes it.
- **Artifact host:** it rejects raw U+FFFD in HTML. `scripts/fix-single.mjs` escapes it after the build.
- **Browser pane:** it isn't signed in to claude.ai, so the published artifact can't be opened there. Test locally.
- **System Python is 3.9.** The backend uses uv with Python 3.12.
