"""Adapter registry.

Each engine lives in its own module that exposes `adapter` (an EngineAdapter).
Modules are loaded if present, so engines can be built in parallel without
editing shared files: just add app/adapters/<module>.py.
"""
import importlib
import logging

from ..contract import EngineAdapter

log = logging.getLogger(__name__)
MODULES = ["postgres", "mongo", "redis_kv", "neo4j_graph", "timescale", "pgvector_engine"]


def load() -> dict[str, EngineAdapter]:
    found: dict[str, EngineAdapter] = {}
    for name in MODULES:
        try:
            mod = importlib.import_module(f"{__name__}.{name}")
        except ModuleNotFoundError as e:
            if e.name and e.name.endswith(name):
                continue  # not built yet
            raise
        found[mod.adapter.id] = mod.adapter
    log.info("adapters loaded: %s", ", ".join(found) or "none")
    return found
