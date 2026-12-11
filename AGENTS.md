# DB Sandbox: guide for any coding agent

This is the single source of project context for every agent working here: Claude Code (`CLAUDE.md`), Gemini in Google Antigravity (`GEMINI.md`, `.agent/rules/`), or anything else that reads `AGENTS.md`. Keep tool-specific notes out of this file. The user switches between agents when credits run out, so the next agent must be able to continue from the repo alone.

**Before you start:** read the "Protocol" and "Session log" sections in `docs/HANDOFF.md`, then run `git status` and `git log --oneline -5`.

A hands-on learning app for database management. You run queries against real databases and watch what happens: which rows are scanned, read, written or locked, how long each step takes, and an "In plain words" explanation. It covers the 10 database types from the user's video at `~/Code/HyperframesVideo/workspace/database-types`.

- **Start here:** read `docs/HANDOFF.md` for current status and what to do next.
- **Bucket list:** parked ideas are in `docs/BACKLOG.md`. Don't start them unless the user asks.

## Layout
```
frontend/   React 18 + Vite + TypeScript. The whole UI. Runs with no backend by default (mock engines).
  src/types.ts            ExecEvent / EngineData / Diagnostic types: the wire contract (mirrors backend/app/contract.py)
  src/data/api.ts         The single data interface the UI calls (mock now; VITE_BACKEND=live → FastAPI)
  src/data/mock/          In-browser engines: pg.ts (alasql), mongo.ts, redis.ts (+ lua.ts, real Lua via fengari-web), neo.ts, txlab.ts (MVCC/locks engine for labs)
  src/data/mock/pgx/      PostgreSQL-extension mocks that subclass PgEngine through its hooks: ts.ts (TimescaleDB), vec.ts (pgvector)
  src/styles/             global SCSS: _tokens (theme + palettes), _base, _primitives (shared classes); each component has its own Name.module.scss
  src/store.ts            zustand store; replay() animates an ExecEvent[] step by step
  src/exec/               ExecPanel (plan steps + metrics), PlainWords + narrate.ts (plain-language narration)
  src/editor/             Monaco (bundled locally, no CDN), intellisense.ts (completions/hover/signatures for SQL, Mongo, Redis+Lua, Cypher)
  src/screens/            Learn, Sandbox, Concurrency, Isolation, IndexLab, Mvcc, Durability, Cdc, Challenges, Compare, Settings (themes)
  src/themes.ts           The color themes (id, name, light/dark mode); their CSS variables are in src/styles/_tokens.scss
  src/learn/content.ts    Learn tab: 10 database types + 10 query languages with examples (also the source for future videos)
  public/videos/types/    Clips cut from the database-types video (one per type + intro + "how to choose")
backend/    FastAPI + uv (Python 3.12). Real engines.
  app/contract.py         Pydantic ExecEvent models + EngineAdapter protocol. READ THIS FIRST.
  app/main.py             REST API (+ a WebSocket variant). Engines are auto-loaded from app/adapters/.
  app/adapters/           One module per engine exposing `adapter`: postgres.py, mongo.py, redis_kv.py, neo4j_graph.py,
                          timescale.py and pgvector_engine.py (both subclass PostgresAdapter)
  tests/                  pytest; each engine test skips if its container isn't running
docker-compose.yml          Profile "core": postgres:17 (54320), mongo:8.0 rs0 (27018), redis:7.4 (63790), neo4j:5.26 (7475/7688)
                            Profile "pgfamily": timescale/timescaledb-ha:pg17 (54321) with TimescaleDB + pgvector, for ts and vec
docs/                       HANDOFF.md (status), architecture/ (diagrams), BACKLOG.md (parked), video/STORYLINES.md
```

## Commands
```bash
docker compose --profile core up -d --wait                       # real engines (Docker Desktop must be running)
docker compose --profile pgfamily up -d --wait                   # TimescaleDB + pgvector (ts and vec engines)
cd backend && uv run uvicorn app.main:app --reload --port 8000   # API
cd backend && uv run pytest -q                                   # backend tests
cd frontend && npm run dev                                       # UI on :5173 with mock engines
cd frontend && VITE_BACKEND=live npm run dev                     # UI against the real backend
cd frontend && npx tsc --noEmit                                  # type-check
cd frontend && npm run build:single                              # single-file build in dist-single/ (+ videos)
```

## API (backend/app/main.py)
- `GET /api/engines` returns `[{id, label, lang, healthy}]`.
- `GET /api/engines/{engine}/presets`
- `POST /api/sandboxes/{engine}/{sandbox}/run` takes `{query, explainOnly}` and returns `ExecEvent[]`. The UI replays this list.
- `POST /api/sandboxes/{engine}/{sandbox}/validate` takes `{query}` and returns `Diagnostic[]` (squiggles in the editor).
- `POST /api/sandboxes/{engine}/{sandbox}/reset` takes `{mode: "seeded"|"empty"}` and returns EngineData.
- `GET /api/sandboxes/{engine}/{sandbox}/data` returns EngineData.
- `WS /api/sandboxes/{engine}/{sandbox}/ws` streams the same events one by one.
- Feature routers are auto-included from `app/<name>.py`:
  - `/api/concurrency`
  - `/api/index-lab`
  - `/api/mvcc`
  - `/api/durability`
  - `/api/cdc`

The engine ids are `pg | mongo | redis | neo | ts | vec`, the same ids the frontend uses. `ts` and `vec` sandboxes are the schemas `sbts_<sandbox>` and `sbvec_<sandbox>` in the pgfamily container.

## Rules that keep things working
- **The event contract is shared.** `frontend/src/types.ts` and `backend/app/contract.py` must match field for field (camelCase). Change both together. That includes the optional `viz` on a tables snapshot (`ChunksViz` for TimescaleDB, `VectorsViz` for pgvector), which feeds `views/TimeChunks.tsx` and `views/VectorSpace.tsx` (three.js, bundled locally).
- **Real signals, not scripts.** Live adapters build events from what the engine reports:
  - Postgres: `EXPLAIN (ANALYZE, FORMAT JSON)`, an AFTER ROW change trigger, `pg_locks`.
  - MongoDB: `explain('executionStats')`, change streams.
  - Redis: SLOWLOG and keyspace notifications.
  - Neo4j: `PROFILE` and query counters.
- **Real timings.** Timings come from the engine, never made up. In mock mode they are labelled "simulated".
- **Match the mock's step labels.** Keep step labels in the same style as the mock engines, for example `Seq Scan on orders` or `Index Scan using orders_cust_id_idx on orders`. `frontend/src/exec/narrate.ts` turns labels into plain words; add patterns there for new labels.
- **Same seed data everywhere.** Every engine uses the "shop" dataset from the mock engines (customers, products, orders), so the Learn examples and challenges work on both mock and live.
- **Sandbox safety:**
  - Statement timeout of 5 s and at most 500 result rows (`app/config.py`).
  - Each sandbox is isolated: a Postgres schema, a Mongo database, a Redis key prefix `sb:{sandbox}:`, or a Neo4j label namespace.
- **Single-file build:**
  - Monaco is bundled locally.
  - `vite.config.ts` defines `process.env.FENGARICONF` for Lua.
  - `scripts/fix-single.mjs` escapes U+FFFD, which the artifact host rejects.
- **Commits:** Conventional Commits (`feat:`, `fix:`, `refactor:`, `docs:`, `chore:`, `test:`; optional scope, e.g. `feat(sandbox):`). No `Co-Authored-By` or other attribution lines, and no agent tags.
- **Styling:** SCSS modules. Put a component's styles in `Name.module.scss` beside it (`import css from './Name.module.scss'`, camelCase class names). Shared classes go in `src/styles/_primitives.scss`. No inline `style={{}}` except data-driven values passed as CSS variables with `cssVars()` from `ui.tsx`.
- **UI copy:** sentence case, plain words, no exclamation marks. The theme comes from the video: ground #07060B → #1B0D25, lilac #C19BFF, violet #A76AFF, mint #49C5AA, coral #FF735C, Outfit + IBM Plex Mono.

## Published preview
The single-file build and its video files are published privately as a Claude artifact at https://claude.ai/artifact/DkHo4fMJHAaRwni7KtizSm. Only Claude can republish it; see `CLAUDE.md`. Other agents: just keep `npm run build:single` working.
