"""The wire contract between the backend and the UI.

Every model here mirrors a TypeScript type in frontend/src/types.ts, field for
field (camelCase on purpose). Change both sides together.

An adapter turns real engine signals (EXPLAIN ANALYZE, explain(), PROFILE,
SLOWLOG, pg_locks, change triggers, keyspace notifications...) into an ordered
list of ExecEvents. The UI replays that list with animation, exactly as it
replays the in-browser mock engines today.
"""
from __future__ import annotations

from typing import Annotated, Any, AsyncIterator, Literal, Protocol, Union

from pydantic import BaseModel, Field

HlKind = Literal["scan", "read", "write", "update", "delete", "lock"]
Id = Union[str, int]


class Step(BaseModel):
    """One step of the plan, with its real duration in milliseconds."""
    type: Literal["step"] = "step"
    label: str
    ms: float
    detail: str | None = None


class Touch(BaseModel):
    """Rows/documents/keys/nodes/edges the previous step touched.

    target: table or collection name, "kv" for Redis keys, "node" / "edge" for Neo4j.
    ids: primary key values (pg), _id (mongo), key names (redis), node/edge ids (neo4j),
    matching the ids used in the Data snapshot so the UI can highlight them.
    """
    type: Literal["touch"] = "touch"
    kind: HlKind
    target: str
    ids: list[Id]
    by: str | None = None


class Release(BaseModel):
    type: Literal["release"] = "release"
    target: str
    ids: list[Id]


# ---- engine visuals: the optional "viz" of a tables snapshot (mirrors Viz in frontend/src/types.ts) ----

class ChunkInfo(BaseModel):
    name: str
    from_: str = Field(alias="from")
    to: str
    rows: int
    compressed: bool

    model_config = {"populate_by_name": True}


class SeriesPoint(BaseModel):
    id: Id
    ts: str
    key: str
    value: float


class ChunksViz(BaseModel):
    """A TimescaleDB hypertable's chunks and readings, for the interactive chunk diagram."""
    kind: Literal["chunks"] = "chunks"
    table: str
    timeColumn: str
    seriesColumn: str
    valueColumn: str
    chunks: list[ChunkInfo]
    series: list[SeriesPoint]
    scanned: list[str] | None = None


class VectorPoint(BaseModel):
    id: Id
    label: str
    vec: list[float]


class VectorsViz(BaseModel):
    """One vector column's embeddings for the 3D view; query/nearest come from the last similarity search."""
    kind: Literal["vectors"] = "vectors"
    table: str
    column: str
    dims: int
    points: list[VectorPoint]
    query: list[float] | None = None
    nearest: list[Id] | None = None


class Data(BaseModel):
    """A fresh snapshot (EngineData, see types.ts) after a write, so the view updates mid-replay."""
    type: Literal["data"] = "data"
    data: dict[str, Any]


class Result(BaseModel):
    type: Literal["result"] = "result"
    columns: list[str]
    rows: list[list[Any]]
    message: str | None = None


class Error(BaseModel):
    type: Literal["error"] = "error"
    message: str


class Done(BaseModel):
    type: Literal["done"] = "done"
    rowsExamined: int
    rowsOut: int
    locks: str
    note: str | None = None


ExecEvent = Annotated[Union[Step, Touch, Release, Data, Result, Error, Done], Field(discriminator="type")]


class Diagnostic(BaseModel):
    message: str
    line: int
    col: int
    endCol: int
    severity: Literal["error", "warning"]


class Preset(BaseModel):
    name: str
    query: str
    blurb: str


class RunRequest(BaseModel):
    query: str
    explainOnly: bool = False


class ResetRequest(BaseModel):
    mode: Literal["seeded", "empty"] = "seeded"


class ValidateRequest(BaseModel):
    query: str


class EngineAdapter(Protocol):
    """What every engine module in app/adapters/ provides as `adapter`.

    `sandbox` is a short id ([a-z0-9_]+). Each sandbox is isolated: its own
    Postgres schema, Mongo database, Redis key prefix, or Neo4j label namespace.
    The default sandbox is "default".

    EngineData shapes returned by snapshot() (see frontend/src/types.ts):
      tables: {"kind":"tables","tables":[{"name","columns":[{"name","type","pk","fk","indexed"}],"rows":[{...}],"indexes":[{"name","column"}]}]}
      docs:   {"kind":"docs","collections":[{"name","docs":[...],"indexes":["field",...]}]}
      kv:     {"kind":"kv","keys":[{"key","type","value","ttl"}]}
      graph:  {"kind":"graph","nodes":[{"id","label","props","x","y"}],"edges":[{"id","type","from","to"}]}
    A tables snapshot may also carry "viz": ChunksViz (TimescaleDB) or VectorsViz (pgvector),
    serialised with model_dump(by_alias=True, exclude_none=True).
    """

    id: str          # "pg" | "mongo" | "redis" | "neo" | "ts" | "vec" (same ids as the frontend)
    lang: str        # "sql" | "mongo" | "redis" | "cypher"
    label: str
    presets: list[Preset]

    async def connect(self) -> None: ...
    async def close(self) -> None: ...
    async def health(self) -> bool: ...
    async def reset(self, sandbox: str, mode: Literal["seeded", "empty"] = "seeded") -> None: ...
    async def snapshot(self, sandbox: str) -> dict[str, Any]: ...
    async def validate(self, sandbox: str, query: str) -> list[Diagnostic]: ...
    def execute(self, sandbox: str, query: str, explain_only: bool = False) -> AsyncIterator[ExecEvent]: ...
