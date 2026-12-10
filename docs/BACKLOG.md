# Bucket list

Ideas the user has parked for later, newest first.

## Backend live test suite (parked 2026-12-10)
- **What:** `pytest` suites under `backend/tests/` (`test_postgres.py`, `test_mongo.py`, `test_redis.py`, `test_neo4j.py`, `test_concurrency.py`) verifying every preset, Learn runnable example, real plan/touch/lock signal, `validate()`, sandbox isolation, and the 15-cell isolation matrix against the `core` Docker containers.
- **Note:** `backend/tests/conftest.py` and `pyproject.toml` (`pythonpath = ["."]`) are already in place when ready to add tests back.

## Query-language video series (parked 2026-12-10)
- **What:** one HyperFrames film per query language, with a chapter per query type (read, filter, insert, update, delete, relationships, aggregate, index, transactions, scripting). That's 10 films of about 2.5–4 min each, separate from the database-type clips.
- **How:** a reusable series kit, modelled on `~/Code/HyperframesVideo/workspace/_kafka-kit` (code panels, local Kokoro narration). It builds every film from `frontend/src/learn/content.ts`, so the videos match the Learn tab's examples.
- **Open decisions:**
  - Storyline A, B or C (see `docs/video/STORYLINES.md`; A is recommended).
  - Narrated or music only.
- **When done:** add each film to `LANG_VIDEOS` in `content.ts`, with chapter times. The Learn tab already shows a placeholder and the chapter list.

## Replication and sharding labs (proposed 2026-12-10, not started)
- **Primary–replica lab:** streaming replication, sync vs async, replica lag, stale reads, failover.
- **Sharding lab:** shard keys, hash vs range, hot shards, scatter-gather queries, rebalancing, two-phase commit.
- **Real backend later:** Postgres replicas, Citus and Redis Cluster in a compose profile.

## Milestone 1: real backend (paused 2026-12-10)
- Docker Compose, FastAPI and a real PostgreSQL wired into the UI. See the plan in `~/.claude/plans/`.
