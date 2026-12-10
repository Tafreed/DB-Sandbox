"""Shared test helpers. Engine tests skip themselves when that engine's container is not running."""
import pytest

from app.contract import Done, Error, Step, Touch


async def run(adapter, query: str, sandbox: str = "test", explain_only: bool = False) -> list:
    return [ev async for ev in adapter.execute(sandbox, query, explain_only)]


def kinds(events) -> list[str]:
    return [e.type for e in events]


def steps(events) -> list[str]:
    return [e.label for e in events if isinstance(e, Step)]


def touched(events, kind: str) -> set:
    return {i for e in events if isinstance(e, Touch) and e.kind == kind for i in e.ids}


def finished_ok(events) -> bool:
    return isinstance(events[-1], Done) and not any(isinstance(e, Error) for e in events)


async def require(adapter):
    try:
        await adapter.connect()
        if not await adapter.health():
            raise RuntimeError("unhealthy")
    except Exception as e:  # pragma: no cover
        pytest.skip(f"{adapter.label} not reachable ({e}); run: docker compose --profile core up -d")
    return adapter
