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
   - Commit everything you changed using a Conventional Commits message (`feat:`, `fix:`, `refactor:`, `docs:`, `chore:`, `test:`, `style:`, `perf:`, with an optional scope such as `feat(sandbox):`). Add no `Co-Authored-By` or other attribution lines, and no agent tags. Which agent did the work goes in the session log, not in commits.
4. **Something only the other agent can do:** put it in "Next" with an owner tag, for example "(Claude: republish the artifact)".

## Session log (newest first)
- **2026-12-11 · Claude (phase 2: TimescaleDB and pgvector):**
  - Two new runnable engines, `ts` (TimescaleDB) and `vec` (pgvector), in mock and live mode. PostGIS moved to phase 3 at the user's request (see BACKLOG).
  - **Mock:** `PgEngine` (`frontend/src/data/mock/pg.ts`) now takes a seed, presets, id and label, and has hooks (`rewrite`, `special`, `scanTable`, `orderSteps`, `afterSelect`, `indexBuild`, `viz`). `mock/pgx/ts.ts` (hypertable with 1-day chunks, fixed "now" = 2026-12-11 12:00 UTC, chunk exclusion, compress/drop chunks, `time_bucket`) and `mock/pgx/vec.ts` (`<->` `<=>` `<#>` rewritten to exact distance functions, HNSW used only when its operator class matches) subclass it. alasql can't use a column named `value`, hence `temp_c`, and needs GROUP BY aliases expanded (`pgx/util.ts`).
  - **Live:** `PostgresAdapter` is now subclassable (`dsn_setting`, `schema_prefix`, `seed_sql`, `seed_order`, `extra_search_path`, `_viz`, `_modify_root`). `adapters/timescale.py` relabels chunk scans from the real plan, counts excluded chunks (or adds a 0 ms "Chunk exclusion" step when the planner removed them), runs `drop_chunks` / `compress_chunk` / `create_hypertable` once (EXPLAIN ANALYZE would run them twice), and unwraps `ModifyHypertable` for inserts. `adapters/pgvector_engine.py` explains HNSW scans and distance sorts and returns the query vector + nearest ids. Both run on the new `pgfamily` compose service (port 54321, `PGX_DSN`), schemas `sbts_<sandbox>` / `sbvec_<sandbox>`; `_timescaledb_internal` is blocked like other cross-schema access.
  - **Visuals:** a `viz` field on tables snapshots (contract in both `types.ts` and `contract.py`). `views/TimeChunks.tsx`: hover, click a chunk to highlight its rows, toggle sensors, drag a window to get a ready-made query, scanned/excluded chunks after a run. `views/VectorSpace.tsx`: three.js (bundled), drag to rotate, scroll to zoom, double-click to reset, hover for vectors; above 3 dimensions it is a still picture with interaction off.
  - Also: Learn examples for both languages are runnable, narration patterns, editor completions/hovers (`EXT_FN` in `intellisense.ts`), one challenge each.
  - Checked: every preset and runnable Learn example on mock and live, the original engines' presets (mock and live Postgres) unchanged, light theme, `tsc` and `build:single`.
- **2026-12-11 · Claude (theme-aware logo):**
  - The Data dune logo now follows the theme. `frontend/src/DuneLogo.tsx` holds the one geometry: `<DuneLogo/>` draws it inline with CSS variables (sidebar), and `applyThemedFavicon()` writes it as an SVG data URI with the current theme's colors into the tab icon. It runs in `App.tsx` right after `applyPalette()`.
  - Color mapping: tile `--bg2` → `--bg0`, bottom row `color-mix(--violet 65%, --bg0)`, middle row `--violet`, top rows `--lilac`, lifted grains `--mint`.
  - `public/favicon.svg` stays as the static Violet night version (shown before the app starts, and the fallback). `apple-touch-icon.png` is static too, because phones save a copy when you add the site to the home screen.
- **2026-12-11 · Claude (sidebar logo and auto-collapse):**
  - The sidebar logo is now the Data dune icon (`<img src="favicon.svg">`, relative like the videos).
  - New setting in Settings → Sidebar: "Auto-collapse sidebar" (store `sideAuto` / `setSideAuto`, localStorage `dbs-side-auto`). When on, the grid keeps a 68 px icon rail and the full sidebar opens over the page while you hover it or tab into it, then closes; the collapse button, edge handle and ⌘/Ctrl B are hidden or ignored. When off, manual collapse works as before (`dbs-side`). Desktop only (the auto rules are inside `@media (min-width: 761px)`).
  - Testing tip: in a background browser pane, CSS transitions don't advance, so `getBoundingClientRect()` can show a stale width. Check the computed style or a screenshot instead.
- **2026-12-11 · Claude (app icon):**
  - The app icon is "Data dune": a sand dune built from data cells, with the top grain (mint) lifted off because it's being queried. The user picked it from 19 concepts; the others were deleted on purpose.
  - Files: `frontend/public/favicon.svg` (the source, linked in `index.html`) and `frontend/public/apple-touch-icon.png` (180 px, square corners because iOS rounds them). Both are linked with relative paths like the videos, so they work in dev, `dist/` and the single-file artifact. Upload both with `index.html` when republishing.
  - To regenerate the PNG after editing the SVG: replace `rx="112"` with `rx="0"`, then `sips -s format png -Z 180 <file>.svg --out apple-touch-icon.png`.
- **2026-12-11 · Claude (themes and settings):**
  - New Settings page (`frontend/src/screens/Settings.tsx`, opened from the bottom of the sidebar). For now it only has the theme gallery: cards with a live preview, filterable by all, dark or light.
  - 18 themes in `frontend/src/themes.ts`, each with a light or dark `mode`:
    - 11 dark, mostly black and grey (the user's preference): Violet night (default), Nord (id `polar`), Dracula, Vesper, Geist Dark, Ayu Dark, OLED Mono, One Dark Pro Darker, Oxocarbon, Material Darker, Kanagawa Dragon. The user removed the other dark themes on purpose; a saved removed theme falls back to Violet night.
    - 7 light: Lilac day, GitHub Light, One Light, Solarized Light, Catppuccin Latte, Gruvbox Light, Rosé Pine Dawn.
  - The separate dark/light toggle and the sidebar palette picker are gone. The theme decides light or dark: store `palette` (a `ThemeId`) and `theme` (its mode), set together by `setPalette`. Saved in localStorage as `dbs-theme-id`; older `dbs-theme`/`dbs-palette` values are migrated on first load.
  - `applyPalette()` in `editor/monaco.ts` sets `data-palette` and `data-theme` on `<html>`, then builds the editor theme `dbs-<id>` from the CSS variables, so light themes get a light editor too.
  - To add a theme: add an entry to `THEMES` and a `[data-palette='<id>']` block in `styles/_tokens.scss` that sets the same variables as the others.
- **2026-12-11 · Claude (remove tutor):**
  - Removed the tutor entirely at the user's request: deleted `backend/app/tutor.py` and its router registration, dropped the `anthropic` dependency (`pyproject.toml`, `uv.lock`), removed `live.tutor` from `frontend/src/data/live.ts`, the Sandbox "Explain this run" button (and `lastEvents`/`lastQuery` in the store), and the Challenges "Explain my query" button and rule-based explainer. Challenges keep hints, check and "Show solution".
  - Updated `AGENTS.md` and `README.md` to match.
- **2026-12-11 · Gemini:**
  - Fixed the three live-engine verification issues and wired the Sandbox tutor:
    - `backend/app/adapters/postgres.py`: removed all hardcoded timings, floors and percentage splits. Sub-steps that PostgreSQL doesn't time separately (`Lock`, `Insert into index`, `CREATE INDEX` key scan, untimed FK checks, and single-statement `BEGIN`/`COMMIT`/`ROLLBACK` notices) now report `0` ms with a detail pointing to the measured step that includes them; failed writes report the failed statement's real measured time on the failing constraint step.
    - `frontend/src/exec/narrate.ts`: added plain-language narration for MongoDB's `Round trip to the server` step (plus `SKIP`, `EOF`, `Nested Loop`, `Merge Join`, `BEGIN transaction`, and `ROLLBACK transaction`).
    - `backend/app/adapters/redis_kv.py`: stopped writing `sb:{sandbox}:__init__` to Redis, tracking initialized sandboxes in memory so `reset(..., 'empty')` leaves zero `sb:{sandbox}:*` keys.
    - `frontend/src/screens/Sandbox.tsx`, `Sandbox.module.scss`, `frontend/src/store.ts`, `backend/app/tutor.py`: added an `"Explain this run"` button next to the output tabs that sends the recorded `ExecEvent[]` to `/api/tutor/explain` without re-executing mutating queries, falling back to a rule-based explanation when offline or without Anthropic credentials.
  - Verified Python imports/syntax, `tsc --noEmit`, and `npm run build:single`.
- **2026-12-11 · Claude (verification of live engines):**
  - Five parallel Claude sessions (Postgres, MongoDB + Redis, Neo4j adapters, live frontend, concurrency backend) are finished. Their work is all committed on `master` (`728016f`, `cc3cb48`, `83e7986`), so there are no branches or worktrees to merge.
  - Checked against the live containers in throwaway sandboxes, since dropped:
    - Every Postgres, MongoDB and Redis preset and every runnable Learn example runs. The only errors are the two that are meant to fail ('Break a constraint' and 'Delete a customer').
    - Concurrency and isolation (`/api/concurrency`) match PostgreSQL's documented behaviour: FOR UPDATE wait and resume, deadlock, lost update at REPEATABLE READ, write skew, and all 15 matrix cells.
  - Gotcha: a client of `/api/concurrency` must keep one event loop across requests (for example `with TestClient(app)`). Otherwise a waiting statement's background task dies and the `resumed` line never appears.
  - Three problems found and not fixed yet; they're under "Next".
- **2026-12-11 · Claude (SCSS modules):**
  - Replaced the single `frontend/src/styles.css` and all inline `style={{}}` with SCSS modules (Vite + `sass-embedded`). Markup stays in `.tsx`; every component or screen with its own look has a `Name.module.scss` beside it, imported as `css`.
  - Shared styles live in `frontend/src/styles/`: `_tokens.scss` (theme variables and the `[data-palette]` sets), `_base.scss` (reset, buttons, inputs), `_primitives.scss` (classes used everywhere: `row`, `stack`, `panel`, `chip`, `seg`, `dot`, `hbar`, `logl`, `note`, `empty`, `tpill`, `t-mint` and so on). `global.scss` pulls them in from `main.tsx`.
  - Helpers in `ui.tsx`: `cx(...)` joins class names, `cssVars({'--c': color})` passes data-driven values as CSS variables. `Icon` takes `size` and `tone` instead of `style`; `Panel` and `Tabs` take `className`.
  - Only values that come from data stay as `style` (engine colors, bar widths, node positions), always through `cssVars`.
- **2026-12-11 · Claude (palettes):**
  - Added 6 dark color palettes: Violet night (default), Midnight, Graphite, Forest terminal, Ember and Polar.
    - They live as `[data-palette]` CSS variable sets in `frontend/src/styles/_tokens.scss`. Add a new one by overriding the same `--bg*`, `--panel*`, `--ink/--muted/--faint`, `--line*` and accent variables.
    - The picker is in the sidebar footer (`PalettePicker` in `App.tsx`). The choice is saved in localStorage as `dbs-palette` (store: `palette`, `setPalette`).
    - `applyPalette()` in `editor/monaco.ts` builds a matching Monaco theme from the CSS variables.
  - Added a sidebar edge handle (shows on hover) as a second way to collapse, besides the logo button and ⌘/Ctrl B.
- **2026-12-11 · Claude (links in other databases):**
  - MongoDB: collections now show side by side as columns (orders, then products). Orders link to products by `items[].sku` with dashed "reference" connectors, for touched orders. Nested lists of small objects render on one line.
  - Redis: a value that exactly names another key is drawn as a dashed reference. The seed now has `session:ana` → `user:1` → `cart:ana` and `user:2` → `cart:ben`; this changed in the mock (`redis.ts`) and the backend (`redis_kv.py`), and an existing live sandbox needs Reset to pick it up. There's a new example, "Follow references", and the narration explains that each hop is its own round trip.
  - The legend now tells solid foreign key lines (enforced) apart from dashed references (followed by your app).
- **2026-12-11 · Claude (link connectors):**
  - Replaced Gemini's animated Bezier link arrows in `frontend/src/views/DataView.tsx` with standard elbow connectors:
    - Right-angled lines with rounded corners. They start and end on card edges, and each one gets its own lane in the gap between tables (in a side lane when the tables are stacked).
    - Static, with a dot at the source and an arrowhead at the target.
  - Tables are ordered so an FK table sits between the tables it references (`orderForLinks`).
  - The stage gap between tables is now 44 px.
  - Removed decorative links: index-jump loops, MongoDB document links (Mongo has no FKs), and Redis key-to-key arcs.
- **2026-12-11 · Claude (later):**
  - Reworked the Sandbox layout (user: "too cluttered, give the visualizer more room"):
    - The database view is now a full-width stage on top.
    - The editor and a tabbed output (Plain words | Plan | Result) sit side by side underneath.
    - Examples and Recent open as a compact drawer, closed by default.
    - Stage tables size to their content (`.stage .tgrid` is a flex wrap), so none is clipped.
  - Files: `frontend/src/screens/Sandbox.tsx` and `frontend/src/styles.css` (rules at the end of the file).
  - Checked at 1440 and 1024 px.
- **2026-12-11 · Claude:**
  - Checked Gemini's 3 commits: type-check, single-file build and mock mode all pass.
  - Republished the artifact (version `1796972243-94ea`).
  - Built the AI tutor:
    - `backend/app/tutor.py`: router `/api/tutor` (`GET /status`, `POST /explain`). Model `claude-opus-5-5` via the Anthropic SDK, low effort, server-side refusal fallbacks. It gets the learner's query, the real execution events, the check result, and the reference solution, which it's told never to reveal.
    - `Challenges.tsx` → "Explain my query" calls it in live mode and falls back to the rule-based tutor with a clear message when it's unavailable.
  - Added an `anthropic` dependency to `backend/pyproject.toml`.
  - CORS now allows any localhost port (`main.py`).
  - Tested end to end against live Postgres. The real Claude call is only checked with a mocked client: this machine has no Anthropic credentials yet.
- **2026-12-10 · Gemini (session 3):**
  - Added animated SVG directional link arrows during query execution across `DataView.tsx`, `ExecPanel.tsx`, `ui.tsx`, and `styles.css`:
    - SQL tables: live curved Bezier arrows connecting touched foreign-key cells (`orders.cust_id` → `customers.id`, `orders.prod_id` → `products.id`) and index badges (`Index Scan`) to matched rows, automatically revealing multi-table views during joins and FK checks.
    - MongoDB docs: animated arrows from `IXSCAN` index badges to matched documents and cross-collection `orders.items[].sku` → `products.sku` links.
    - Neo4j graph: colored directional arrowheads (including bidirectional `FRIEND` markers) and animated traversal flow dashes along active edges.
    - Redis keyspace & Execution plan: active key pointer arrows, sequential multi-key flow arcs, and vertical step-to-step connector arrows in `ExecPanel`.
  - Stopped all background dev servers and `core` Docker containers cleanly per user request.
- **2026-12-10 · Gemini (session 2):**
  - Wired the remaining 4 labs and practice screens to real database containers in `VITE_BACKEND=live` mode:
    - `backend/app/index_lab.py` + `IndexLab.tsx`: real `generate_series(1, N)` up to 1M rows, B-tree `CREATE`/`DROP INDEX`, real `EXPLAIN (ANALYZE, BUFFERS)`, and measured single-row `INSERT` cost.
    - `backend/app/mvcc.py` + `Mvcc.tsx`: real heap page 0 tuple inspection via PostgreSQL `pageinspect` (`heap_page_items`, `tuple_data_split`, `pg_xact_status`), live `REPEATABLE READ` snapshot reader `T1`, uncommitted/rolled-back writer `T2`, and `VACUUM`.
    - `backend/app/durability.py` + `Durability.tsx`: real `pg_current_wal_insert_lsn()`, `pg_current_wal_flush_lsn()`, `pg_control_checkpoint()`, and real Docker `SIGKILL` (`kill -9`) + `docker start` crash recovery reading PostgreSQL's redo logs.
    - `backend/app/cdc.py` + `Cdc.tsx`: real PostgreSQL logical replication slot (`test_decoding` with `REPLICA IDENTITY FULL`), slot byte lag (`pg_wal_lsn_diff`), `AFTER ROW` trigger vs committed WAL comparison on `ROLLBACK`, plus Level 2 streaming through Redis Streams (`sb:cdc:stream`) into a MongoDB read model (`sb_cdc_sink.read_model`).
    - `Challenges.tsx` and `Compare.tsx` now execute against `api.execute` / `api.validate` in live mode.
  - Redesigned the UI across `styles.css`, `ui.tsx`, `DataView.tsx`, and every screen to eliminate cramped multi-panel stacking: centered max-width layout, larger spacing/typography, reusable `<Tabs>` views, single-table/collection focus filters, and collapsible example/history/custom-SQL drawers.
- **2026-12-10 · Gemini:**
  - Took over after Claude's 5 parallel sessions stopped (`mongo.py`, `neo4j_graph.py`, `concurrency.py`, and frontend live Sandbox wiring were finished on disk; `postgres.py` and `redis_kv.py` had not been written yet).
  - Built `backend/app/adapters/postgres.py` (`EXPLAIN (ANALYZE, FORMAT JSON)` leaf-first plan walking, `AFTER ROW` PL/pgSQL change trigger into `__dbsb_changes` for write/update/delete touches, `pg_locks` inspection, and `PREPARE` validation) and `backend/app/adapters/redis_kv.py` (`sb:<sandbox>:` key isolation, `SLOWLOG` microsecond timings, `KEA` keyspace notifications, and `MONITOR` `[0 lua]` inner `redis.call()` tracing for `EVAL`/`EVALSHA`).
  - Wired `frontend/src/screens/Concurrency.tsx`, `frontend/src/screens/Isolation.tsx`, and `frontend/src/data/live.ts` to `/api/concurrency` when `VITE_BACKEND=live`, keeping mock mode and `npm run build:single` intact.
  - Parked the backend `pytest` test suite in `docs/BACKLOG.md` per user request.
- **2026-12-10 · Claude:**
  - Built the mock UI, the Learn tab and the backend foundation (commit `1e40244`).
  - Started 5 parallel Claude sessions for the real backend (see "In progress"). They write without committing, so their work shows up as uncommitted changes.
  - Moved the project guide to `AGENTS.md`, shared with Gemini.

## Done
- **Milestone 0: the mock web app** (`frontend/`) is complete and works with no backend:
  - Learn tab (video clips per database type, examples for 10 query languages)
  - Sandbox (4 engines, Monaco autocomplete and diagnostics, "In plain words" narration, Redis Lua)
  - Labs: concurrency, isolation, index, MVCC, crash/recovery, CDC
  - Challenges with hints, and engine compare
  - Published privately at https://claude.ai/artifact/DkHo4fMJHAaRwni7KtizSm
- **Backend foundation** (`backend/`):
  - `app/contract.py` (ExecEvent models + EngineAdapter protocol)
  - `app/main.py` (REST + WebSocket API that auto-loads adapters and optional routers)
  - `app/config.py`
  - `tests/conftest.py` helpers
  - `docker-compose.yml` profile `core`, with the 4 engines and capped memory
- **Milestone 1 & 2: live backend + all labs live + spacious UI**:
  - Live engine adapters: `postgres.py`, `mongo.py`, `redis_kv.py`, `neo4j_graph.py`
  - Live lab routers: `concurrency.py`, `index_lab.py`, `mvcc.py`, `durability.py`, `cdc.py`
  - Frontend `VITE_BACKEND=live` mode across Sandbox, Concurrency, Isolation, Index lab, MVCC, Crash & Recovery, CDC, Challenges, and Compare
  - Uncluttered, tabbed UI layout across all screens (`npm run build:single` verified)

## In progress
None.

## Next
Nothing is in progress or queued. Everything not built yet is in `docs/BACKLOG.md` (updated 2026-12-11): phase 2 and 3 engines, replication and sharding labs, the query-language videos, the backend test suite, and smaller extras. Only start those when the user asks.

## Gotchas learned so far
- **Styling:** SCSS modules only (see AGENTS.md). No inline `style={{}}` except data values passed through `cssVars()`.
- **CSS class names:** Monaco uses `.main` inside its suggest widget, so never name a global CSS class `.main`.
- **fengari:** the Node build breaks in browsers. Use `fengari-web`, plus `define process.env.FENGARICONF` in vite.config.ts.
- **Vite scanning:** Vite scanned `dist-single/index.html` for deps. `optimizeDeps.entries: ['index.html']` fixes it.
- **Artifact host:** it rejects raw U+FFFD in HTML. `scripts/fix-single.mjs` escapes it after the build.
- **Browser pane:** it isn't signed in to claude.ai, so the published artifact can't be opened there. Test locally.
- **System Python is 3.9.** The backend uses uv with Python 3.12.
