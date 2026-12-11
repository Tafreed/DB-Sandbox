# Architecture

DB Sandbox is a React app that runs queries and replays what the database did: which rows were scanned, read, written or locked, how long each step took, and a plain-language explanation. It runs in two modes:

- **Mock mode** (default): everything runs in the browser. In-browser engines imitate PostgreSQL, MongoDB, Redis, Neo4j, TimescaleDB and pgvector, and their timings are labelled "simulated".
- **Live mode** (`VITE_BACKEND=live`): the same UI calls a FastAPI backend, which runs the query on real databases in Docker and turns what each engine reports into events.

Both modes speak the same contract, a list of `ExecEvent`s, so the UI doesn't know or care where the events came from.

## System overview

```mermaid
flowchart TB
  subgraph Browser["Browser: frontend/ (React 18, Vite, TypeScript)"]
    direction LR
    UI["Screens<br/>Learn, Sandbox, labs, Challenges,<br/>Compare, Settings"]
    Store["store.ts<br/>zustand state + replay()"]
    Api["data/api.ts<br/>one interface for the UI"]
    Mock["data/mock/<br/>pg (alasql), mongo, redis + Lua,<br/>neo, txlab"]
    Live["data/live.ts<br/>fetch client"]
    UI --> Store --> Api
    Api -- "mock mode" --> Mock
    Api -- "live mode" --> Live
  end

  subgraph Backend["backend/ (FastAPI, Python 3.12, uv)"]
    direction LR
    Main["main.py<br/>engine and sandbox routes"]
    Adapters["adapters/<br/>postgres, mongo, redis_kv,<br/>neo4j_graph, timescale,<br/>pgvector_engine"]
    Labs["Lab routers<br/>concurrency, index_lab, mvcc,<br/>durability, cdc"]
    Contract["contract.py<br/>ExecEvent models"]
    Main --> Adapters
    Adapters -.-> Contract
    Labs -.-> Contract
  end

  subgraph Docker["Docker: profiles core and pgfamily"]
    direction LR
    PG[("PostgreSQL 17<br/>:54320")]
    MG[("MongoDB 8 rs0<br/>:27018")]
    RD[("Redis 7.4<br/>:63790")]
    N4[("Neo4j 5.26<br/>:7688")]
    PX[("TimescaleDB + pgvector<br/>:54321")]
  end

  Live -- "HTTP JSON (+ WebSocket)" --> Main
  Live -- "HTTP JSON" --> Labs
  Adapters --> PG & MG & RD & N4 & PX
  Labs -- "all labs; the crash lab also<br/>kills and restarts the container" --> PG
  Labs -. "CDC level 2" .-> RD & MG
```

## Running a query

The editor sends the query to the data layer, which returns the whole `ExecEvent[]` list at once. `replay()` in the store then plays the events back one by one, so the animation speed is up to the UI, not the database.

```mermaid
sequenceDiagram
  actor U as User
  participant E as QueryEditor (Monaco)
  participant S as store.run / replay
  participant A as data/api.ts
  participant M as Mock engine
  participant F as FastAPI /run
  participant AD as Engine adapter
  participant DB as Real database

  U->>E: Run (Ctrl/Cmd + Enter)
  E->>S: run(query)
  S->>A: api.run(engine, query)
  alt mock mode
    A->>M: execute in the browser
    M-->>A: ExecEvent[] (simulated timings)
  else live mode
    A->>F: POST /api/sandboxes/{engine}/{sandbox}/run
    F->>AD: adapter.run(sandbox, query)
    AD->>DB: query + EXPLAIN / explain() / PROFILE / SLOWLOG
    DB-->>AD: plan, timings, changed rows, locks
    AD-->>F: ExecEvent[] (real timings)
    F-->>A: JSON
  end
  A-->>S: ExecEvent[]
  loop each event, paced by the replay speed
    S->>S: update steps, highlights, data, result
  end
  Note over S: DataView highlights rows,<br/>ExecPanel shows steps and times,<br/>PlainWords narrates (exec/narrate.ts)
```

While you type, the editor also calls `validate` (debounced) and draws the returned `Diagnostic[]` as squiggles. Completions and hovers come from `editor/intellisense.ts`, using the current schema.

## The event contract

`frontend/src/types.ts` and `backend/app/contract.py` define the same types, field for field in camelCase. Change both together.

| Event | Meaning | Drives |
|---|---|---|
| `step` | One step of the plan, with its time in ms | Execution plan, plain-words narration |
| `touch` | Rows hit by a step: `scan`, `read`, `write`, `update`, `delete` or `lock` | Row highlights in the data view |
| `release` | Locks released | Removes lock badges |
| `data` | A fresh snapshot of the sandbox's data | Data view contents |
| `result` | Columns and rows returned | Result tab |
| `error` | The engine's own error message | Error box and narration |
| `done` | Rows examined, rows out, locks held | Metrics cards |

`EngineData` (the `data` event and `GET /data`) has one shape per kind of database: `tables` (Postgres, TimescaleDB, pgvector), `docs` (MongoDB), `kv` (Redis) and `graph` (Neo4j). A `tables` snapshot can also carry a `viz`: the chunks of a TimescaleDB hypertable (with the chunks the last query scanned), or the embeddings of a pgvector column (with the last query vector and its nearest rows). The data view draws it above the tables.

### Where live events come from

Live adapters build events from what the engine reports, never from scripts:

| Engine | Plan and timings | Changed rows | Locks |
|---|---|---|---|
| PostgreSQL | `EXPLAIN (ANALYZE, FORMAT JSON)`, walked leaf-first | AFTER ROW change trigger | `pg_locks` for the session, before commit |
| MongoDB | `explain('executionStats')` stage tree | The documents a write matched | The documents a write locks |
| Redis | `SLOWLOG` in microseconds (round trip if there's no entry) | Keyspace notifications | None (single-threaded, no row locks) |
| Neo4j | `PROFILE` operators | Returned ids and a before/after diff | None |
| TimescaleDB | PostgreSQL's, plus chunk scans relabelled and chunk exclusion counted from the plan and `timescaledb_information.chunks` | AFTER ROW change trigger; chunk drops and compression from the chunk catalog before and after | `pg_locks` |
| pgvector | PostgreSQL's, with HNSW / IVFFlat index scans and distance sorts explained | AFTER ROW change trigger | `pg_locks` |

The CDC lab reads changes separately, from a Postgres logical replication slot.

## Sandboxes

Every engine is split into isolated sandboxes (default `default`):

- PostgreSQL: one schema per sandbox.
- MongoDB: one database per sandbox.
- Redis: one key prefix per sandbox, `sb:{sandbox}:`.
- Neo4j: one label namespace per sandbox.

All of them seed the same "shop" dataset (customers, products, orders), so Learn examples and challenges work the same on mock and live. Each statement has a 5 second timeout and returns at most 500 rows (`backend/app/config.py`).

## Labs

Every lab has a mock version in the browser (`data/mock/txlab.ts` and friends) and a live version backed by its own router. Live labs work in their own Postgres schemas, separate from the Sandbox.

| Screen | Router | What it uses for real |
|---|---|---|
| Concurrency, Isolation | `/api/concurrency` | Two real Postgres connections (T1, T2), `pg_blocking_pids()`, `pgrowlocks`, real deadlock and serialization errors |
| Index lab | `/api/index-lab` | Tables of 1,000 to 1,000,000 rows, real B-tree indexes, `EXPLAIN (ANALYZE, BUFFERS)` |
| MVCC internals | `/api/mvcc` | `pageinspect` on heap page 0, `xmin` / `xmax`, `VACUUM` |
| Crash and recovery | `/api/durability` | WAL LSNs, `kill -9` on the Postgres container, recovery log lines |
| Change data capture | `/api/cdc` | A logical replication slot; level 2 adds a Redis Stream topic and a MongoDB read model |
| Challenges, Compare | engine routes | The normal `run` endpoint on each engine |

Lab routers are optional: `main.py` includes each one if its module exists, so a lab can be added without touching the core.

## Inside the frontend

```mermaid
flowchart TB
  App["App.tsx<br/>sidebar, header, screen switch"]
  App --> Screens["screens/<br/>one file + .module.scss each"]
  App --> Theme["themes.ts + styles/_tokens.scss<br/>data-palette / data-theme on html"]
  Screens --> Views["views/DataView.tsx<br/>tables, documents, keys, graph,<br/>TimeChunks, VectorSpace (three.js)"]
  Screens --> Exec["exec/<br/>ExecPanel, PlainWords, narrate.ts"]
  Screens --> Editor["editor/<br/>QueryEditor, monaco.ts, intellisense.ts"]
  Screens --> Learn["learn/<br/>content.ts, VideoPlayer"]
  Views & Exec & Editor --> Store["store.ts"]
  Theme --> Editor
  Store --> Api["data/api.ts"]
```

- **State:** one zustand store (`store.ts`) holds the engine, data snapshots, highlights, plan steps, result, metrics, history and theme.
- **Styling:** SCSS modules. Each component has a `Name.module.scss` beside it, and shared classes live in `styles/_primitives.scss`. Only data-driven values go inline, as CSS variables through `cssVars()`.
- **Themes:** every theme is a set of CSS variables in `styles/_tokens.scss`, chosen by `data-palette` on `<html>`. `editor/monaco.ts` builds the editor theme from the same variables, so the editor always matches.
- **Editor:** Monaco is bundled locally (no CDN), so the app also works as a single file.

## Builds and where they run

```mermaid
flowchart LR
  Src["frontend/src"] --> Dev["npm run dev<br/>localhost:5173, mock engines"]
  Src --> DevLive["VITE_BACKEND=live npm run dev<br/>calls the API on :8000"]
  Src --> Single["npm run build:single<br/>one HTML file in dist-single/"]
  Single --> Artifact["Private Claude artifact<br/>(published by Claude)"]
  Videos["public/videos/types/"] --> Artifact
```

The single-file build inlines all code and styles. `scripts/fix-single.mjs` escapes U+FFFD, which the artifact host rejects. The video clips are uploaded next to the HTML file.
