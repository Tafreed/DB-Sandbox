# DB Sandbox

A hands-on app for learning how databases work. You run queries and watch what happens step by step: which rows, documents, keys or nodes are scanned, read, written or locked, how long each step takes, and what it all means in plain words.

## What you can do

- **Learn:** short video clips on 10 database types, and 10 query languages with examples you can run.
- **Sandbox:** write queries for PostgreSQL, MongoDB, Redis (including Lua scripts), Neo4j, TimescaleDB and pgvector, with autocomplete and error hints. TimescaleDB gets an interactive chunk diagram, and pgvector a 3D view of the embeddings you can rotate and zoom. The data view animates every row the query touches, and three tabs explain the run: in plain words, the plan with timings, and the result.
- **Labs:**
  - **Concurrency:** two transactions side by side, with row locks, waits and deadlocks.
  - **Isolation levels:** which anomalies each isolation level allows, from real runs.
  - **Index lab:** make a slow query fast with an index, on up to 1 million rows.
  - **MVCC internals:** row versions, dead tuples and `VACUUM`.
  - **Crash and recovery:** crash the database and see what survives, and why.
  - **Change data capture:** stream committed changes to other systems.
- **Challenges:** practice tasks that check your answer, with hints.
- **Compare engines:** the same question answered on four databases, with timings.
- **Settings:** dark and light color themes.

## Run it on your machine

You need [Node.js](https://nodejs.org) 18 or later.

### Quick start: everything in the browser

No databases or Docker needed. The app uses built-in engines that run in your browser, and labels their timings as simulated.

```bash
cd frontend
npm install
npm run dev
```

Open [http://localhost:5173](http://localhost:5173).

### With real databases

Queries and labs run on real PostgreSQL, MongoDB, Redis, Neo4j, TimescaleDB and pgvector, with real plans, timings and locks.

You also need [Docker Desktop](https://www.docker.com/products/docker-desktop/) (running) and [uv](https://docs.astral.sh/uv/), which installs Python 3.12 for you. The four databases are capped at about 2.5 GB of memory in total.

1. Start the databases:
   ```bash
   docker compose --profile core up -d --wait
   ```
   They use uncommon ports so they don't clash with databases you already have: PostgreSQL `54320`, MongoDB `27018`, Redis `63790`, Neo4j `7475` and `7688`.

   For TimescaleDB and pgvector, also start their PostgreSQL (port `54321`, about 1.5 GB to download the first time):
   ```bash
   docker compose --profile pgfamily up -d --wait
   ```

2. Start the backend, in a new terminal:
   ```bash
   cd backend
   uv run uvicorn app.main:app --reload --port 8000
   ```

3. Start the app, in another terminal:
   ```bash
   cd frontend
   npm install
   VITE_BACKEND=live npm run dev
   ```

Open [http://localhost:5173](http://localhost:5173). The sidebar shows "live backend" when it's connected.

When you're done, stop the databases:

```bash
docker compose --profile core --profile pgfamily stop
```

Your data is kept. Use `down` instead of `stop` to remove the containers.

## More

- How it's built: [docs/architecture](docs/architecture/README.md)
- Project status and next steps: [docs/HANDOFF.md](docs/HANDOFF.md)
