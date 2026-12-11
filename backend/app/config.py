"""Connection settings. Defaults match docker-compose.yml (non-standard host ports to avoid clashes)."""
import os

PG_DSN = os.getenv("PG_DSN", "postgresql://sandbox:sandbox@localhost:54320/sandbox")
# TimescaleDB + pgvector (docker compose --profile pgfamily)
PGX_DSN = os.getenv("PGX_DSN", "postgresql://sandbox:sandbox@localhost:54321/sandbox")
MONGO_URL = os.getenv("MONGO_URL", "mongodb://localhost:27018/?replicaSet=rs0&directConnection=true")
REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:63790/0")
NEO4J_URL = os.getenv("NEO4J_URL", "bolt://localhost:7688")
NEO4J_AUTH = (os.getenv("NEO4J_USER", "neo4j"), os.getenv("NEO4J_PASSWORD", "sandboxpass"))

# Safety limits applied by every adapter.
STATEMENT_TIMEOUT_MS = int(os.getenv("STATEMENT_TIMEOUT_MS", "5000"))
MAX_ROWS = int(os.getenv("MAX_ROWS", "500"))
CORS_ORIGINS = os.getenv("CORS_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173").split(",")
