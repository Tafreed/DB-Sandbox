"""DB Sandbox API.

Run: uv run uvicorn app.main:app --reload --port 8000   (from backend/)
The frontend uses it when started with VITE_BACKEND=live.
"""
from __future__ import annotations

import importlib
import re
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from pydantic import TypeAdapter

from . import config
from .adapters import load
from .contract import Diagnostic, Done, Error, ExecEvent, Preset, ResetRequest, RunRequest, ValidateRequest

ADAPTERS = load()
events_json = TypeAdapter(list[ExecEvent])


@asynccontextmanager
async def lifespan(_: FastAPI):
    for a in ADAPTERS.values():
        try:
            await a.connect()
        except Exception:  # an engine that is down must not stop the others
            pass
    yield
    for a in ADAPTERS.values():
        try:
            await a.close()
        except Exception:
            pass


app = FastAPI(title="DB Sandbox", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=config.CORS_ORIGINS,
    allow_origin_regex=r"http://(localhost|127\.0\.0\.1)(:\d+)?",  # any local dev port
    allow_methods=["*"],
    allow_headers=["*"],
)

# Optional feature routers (built in parallel). Each module exposes `router` (an APIRouter under /api/...).
for _name in ("concurrency", "cdc", "index_lab", "mvcc", "durability", "tutor"):
    try:
        app.include_router(importlib.import_module(f"app.{_name}").router)
    except ModuleNotFoundError as _e:
        if not (_e.name or "").endswith(_name):
            raise


def get(engine: str, sandbox: str):
    if not re.fullmatch(r"[a-z0-9_]{1,32}", sandbox):
        raise HTTPException(400, "sandbox ids are 1-32 chars of a-z, 0-9 and _")
    a = ADAPTERS.get(engine)
    if not a:
        raise HTTPException(404, f"engine {engine} is not available")
    return a


@app.get("/api/engines")
async def engines():
    out = []
    for a in ADAPTERS.values():
        try:
            ok = await a.health()
        except Exception:
            ok = False
        out.append({"id": a.id, "label": a.label, "lang": a.lang, "healthy": ok})
    return out


@app.get("/api/engines/{engine}/presets", response_model=list[Preset])
async def presets(engine: str):
    return get(engine, "default").presets


@app.post("/api/sandboxes/{engine}/{sandbox}/reset")
async def reset(engine: str, sandbox: str, body: ResetRequest):
    a = get(engine, sandbox)
    await a.reset(sandbox, body.mode)
    return await a.snapshot(sandbox)


@app.get("/api/sandboxes/{engine}/{sandbox}/data")
async def data(engine: str, sandbox: str):
    return await get(engine, sandbox).snapshot(sandbox)


@app.post("/api/sandboxes/{engine}/{sandbox}/validate", response_model=list[Diagnostic])
async def validate(engine: str, sandbox: str, body: ValidateRequest):
    return await get(engine, sandbox).validate(sandbox, body.query)


async def collect(engine: str, sandbox: str, body: RunRequest) -> list:
    a = get(engine, sandbox)
    events: list = []
    try:
        async for ev in a.execute(sandbox, body.query, body.explainOnly):
            events.append(ev)
    except Exception as e:  # adapters should yield Error themselves; this is the safety net
        events.append(Error(message=str(e)))
    if not any(isinstance(e, (Done, Error)) for e in events):
        events.append(Error(message="The engine stopped without finishing."))
    return events


@app.post("/api/sandboxes/{engine}/{sandbox}/run")
async def run(engine: str, sandbox: str, body: RunRequest):
    """Run a query and return every ExecEvent at once (what the UI's replayer expects)."""
    return events_json.dump_python(await collect(engine, sandbox, body), mode="json")


@app.websocket("/api/sandboxes/{engine}/{sandbox}/ws")
async def run_ws(ws: WebSocket, engine: str, sandbox: str):
    """Streaming variant: send {"query", "explainOnly"}, receive events one by one."""
    await ws.accept()
    try:
        while True:
            body = RunRequest(**(await ws.receive_json()))
            a = get(engine, sandbox)
            async for ev in a.execute(sandbox, body.query, body.explainOnly):
                await ws.send_json(ev.model_dump(mode="json"))
    except WebSocketDisconnect:
        pass
