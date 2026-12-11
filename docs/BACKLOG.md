# Bucket list

Everything not built yet. Nothing here starts until the user asks for it. Updated 2026-12-11.

The four core engines (PostgreSQL, MongoDB, Redis, Neo4j) run live with real plans, timings and locks, and all six labs, Challenges and Compare work on them. What's left:

## More database types

Six of the ten types in the Learn tab still show "coming". Their preview text and lab ideas are in `frontend/src/data/engines.ts` (the `preview` field). Each needs a mock engine, a live adapter in `backend/app/adapters/`, a data view, editor support and Learn examples marked runnable.

### Phase 2: the Postgres family
- **Time-series, TimescaleDB:** a `sensor_readings` hypertable; inserts land in the newest chunk, `time_bucket()` scans only the chunks it needs, and compression and retention show per chunk.
- **Vector, pgvector:** product embeddings with an HNSW index; compare exact and approximate nearest-neighbour search for recall and time.
- **Spatial, PostGIS:** stores and delivery zones on a map; `ST_DWithin` uses a GiST index, and the map highlights the bounding boxes it checked.
- **How:** one `timescale/timescaledb-ha` container with a separate database for each, in a new compose profile (`pgfamily`).

### Phase 3: distributed engines
- **Wide-column, Cassandra:** a write goes to a coordinator and replicates, consistency levels (ONE, QUORUM, ALL) can be tuned, and timings come from `TRACING ON`.
- **Search engine, Elasticsearch:** an inverted index over product reviews, BM25 scoring, and results merged from shards; timings come from the profile API.
- **NewSQL, CockroachDB:** tables split into ranges across 3 nodes, writes wait for a Raft quorum, and contending transactions retry automatically.
- **How:** a `distributed` compose profile with capped memory (Cassandra 1 GB heap, Elasticsearch 512 MB to 1 GB, CockroachDB 256 MB cache).

## New labs

### Replication and sharding (proposed 2026-12-10)
- **Primary–replica lab:** streaming replication, sync vs async, replica lag, stale reads, failover.
- **Sharding lab:** shard keys, hash vs range, hot shards, scatter-gather queries, rebalancing, two-phase commit.
- **Real backend:** Postgres replicas, Citus and Redis Cluster in a compose profile.

## Learning content

### Query-language video series (parked 2026-12-10)
- **What:** one HyperFrames film per query language, with a chapter per query type (read, filter, insert, update, delete, relationships, aggregate, index, transactions, scripting). That's 10 films of about 2.5–4 min each, separate from the database-type clips.
- **How:** a reusable series kit, modelled on `~/Code/HyperframesVideo/workspace/_kafka-kit` (code panels, local Kokoro narration). It builds every film from `frontend/src/learn/content.ts`, so the videos match the Learn tab's examples.
- **Open decisions:** storyline A, B or C (see `docs/video/STORYLINES.md`; A is recommended), and narrated or music only.
- **When done:** add each film to `LANG_VIDEOS` in `content.ts`, with chapter times. The Learn tab already shows a placeholder and the chapter list.

### AI tutor (removed 2026-12-11)
- Gemini removed the tutor from Challenges, the Sandbox and the backend in `565f6d4`. It explained a query or a run and gave hints, using the Anthropic API on the backend, with a rule-based fallback.
- **If revived:** restore it from git history (`backend/app/tutor.py` and its UI before `565f6d4`) and use the current recommended Claude model. The API key stays on the backend, never in the browser.

## Quality

### Backend test suite (parked 2026-12-10)
- **What:** `pytest` suites under `backend/tests/` (`test_postgres.py`, `test_mongo.py`, `test_redis.py`, `test_neo4j.py`, `test_concurrency.py`) checking every preset and runnable Learn example, the real plan, touch and lock signals, `validate()`, sandbox isolation and the 15-cell isolation matrix against the `core` containers.
- **Note:** `backend/tests/conftest.py` and `pyproject.toml` (`pythonpath = ["."]`) are already in place. Throwaway scripts in earlier sessions already confirmed all of these by hand.

## Smaller extras (from the original plan)
- **Snapshots:** save and restore a sandbox (`pg_dump` / `mongodump` into a volume).
- **Import:** load your own CSV or JSON into a sandbox.
- **Schema designer:** draw tables and relationships, and get the DDL.
- **Query history:** bookmarks and named queries, on top of the existing Recent list.
- **Mobile:** the auto-collapse sidebar setting only applies on desktop widths; small screens keep the top bar.

## Open decisions for the user
- **Release to `master`:** all work is on `develop`. Pushing to `master` directly isn't allowed, so release with a pull request from `develop`.
- **`backup/pre-msg-rewrite` branch:** a local backup from the commit-message rewrite; keep it or delete it.
