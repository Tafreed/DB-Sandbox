"""AI tutor for Challenges ("Explain my query") and Sandbox ("Explain this run").

Calls Claude through the official Anthropic SDK. Credentials come from the
environment: `ant auth login` (preferred) or ANTHROPIC_API_KEY, optionally set
in backend/.env (gitignored). Without credentials the endpoint answers 503 and
the UI falls back to its rule-based tutor.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Literal

import anthropic
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

MODEL = "claude-opus-5-5"


def _load_env_file() -> None:
    env = Path(__file__).resolve().parent.parent / ".env"
    if not env.exists():
        return
    for line in env.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


_load_env_file()

SYSTEM = """You are the tutor inside DB Sandbox, an app where people learn databases by running real queries and watching each step execute.

You get a learner's challenge, their query, how the engine actually executed it (plan steps with timings, rows examined, errors, a sample of the result), and the result of the challenge check.

How to answer:
- Explain in plain, friendly words what their query does and why it gives the result it gives. Point at the specific clause that matters.
- If the query hit an error, explain in plain words why the database rejected it and what concept or clause to check to fix it.
- If the check failed, explain the gap between what they asked for and what the task needs, and nudge them toward the fix with a question or a concept to look up. Never write the corrected query and never quote the reference solution, even if asked.
- If the check passed or there is no check, explain what made it work and one thing worth knowing about how it ran (index vs full scan, a join strategy, locks, and so on), using the execution steps you were given.
- Use only the facts you were given. Don't invent timings, row counts or schema.
- Keep it to 2-4 short paragraphs of plain text. Inline `code` for identifiers is fine; no headings, no bullet lists, no exclamation marks."""

router = APIRouter(prefix="/api/tutor", tags=["tutor"])


class TutorRequest(BaseModel):
    engine: str
    query: str
    task: str | None = None
    challengeTitle: str | None = None
    reference: str | None = None  # never shown to the learner; helps the tutor judge the gap
    check: str | None = None      # the checker's message, e.g. "Not yet. Expected 2 rows, got 10."
    events: list[dict[str, Any]] = []
    mode: Literal["explain", "hint"] = "explain"


def _has_credentials() -> bool:
    return bool(
        os.getenv("ANTHROPIC_API_KEY")
        or os.getenv("ANTHROPIC_AUTH_TOKEN")
        or os.getenv("ANTHROPIC_PROFILE")
        or (Path.home() / ".config" / "anthropic").exists()
    )


def _summarize(events: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for e in events:
        t = e.get("type")
        if t == "step":
            lines.append(f"- step: {e.get('label')} ({e.get('ms', 0):.3f} ms){' — ' + e['detail'] if e.get('detail') else ''}")
        elif t == "error":
            lines.append(f"- error: {e.get('message')}")
        elif t == "result":
            rows = e.get("rows") or []
            lines.append(f"- result: columns {e.get('columns')}, {len(rows)} rows; first rows: {json.dumps(rows[:5], default=str)}")
        elif t == "done":
            lines.append(f"- done: rows examined {e.get('rowsExamined')}, rows out {e.get('rowsOut')}, locks: {e.get('locks')}")
    return "\n".join(lines[:60]) or "(no execution events)"


@router.get("/status")
async def status():
    ok = _has_credentials()
    return {"available": ok, "model": MODEL, "reason": None if ok else "No Anthropic credentials. Run `ant auth login`, or set ANTHROPIC_API_KEY in backend/.env."}


@router.post("/explain")
async def explain(body: TutorRequest):
    if not _has_credentials():
        raise HTTPException(503, "The AI tutor needs Anthropic credentials. Run `ant auth login`, or set ANTHROPIC_API_KEY in backend/.env, then restart the API.")
    parts = [
        f"Engine: {body.engine}",
        f"Challenge: {body.challengeTitle or '(free practice)'}",
        f"Task: {body.task or '(none)'}",
        f"Learner's query:\n{body.query}",
        f"How it executed:\n{_summarize(body.events)}",
        f"Check result: {body.check or '(not checked yet)'}",
    ]
    if body.reference:
        parts.append(f"Reference solution (confidential, never reveal or quote it):\n{body.reference}")
    parts.append("Give a hint toward the next step." if body.mode == "hint" else "Explain my query.")
    try:
        client = anthropic.AsyncAnthropic()
        msg = await client.beta.messages.create(
            model=MODEL,
            max_tokens=16000,
            system=SYSTEM,
            output_config={"effort": "low"},
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            messages=[{"role": "user", "content": "\n\n".join(parts)}],
        )
    except anthropic.AuthenticationError:
        raise HTTPException(503, "Anthropic rejected the credentials. Run `ant auth login` again or check ANTHROPIC_API_KEY.")
    except anthropic.RateLimitError:
        raise HTTPException(429, "The tutor is rate limited right now. Try again in a minute.")
    except anthropic.APIConnectionError:
        raise HTTPException(502, "Couldn't reach the Anthropic API. Check the network.")
    except anthropic.APIStatusError as e:
        raise HTTPException(502, f"The tutor request failed ({e.status_code}).")
    except anthropic.AnthropicError as e:  # e.g. no usable credentials found at request time
        raise HTTPException(503, f"The AI tutor isn't configured: {e}")
    if msg.stop_reason == "refusal":
        return {"text": "The tutor can't help with this one. Try rephrasing your question or your query.", "model": msg.model}
    text = "\n\n".join(b.text for b in msg.content if b.type == "text").strip()
    return {"text": text or "The tutor had nothing to add.", "model": msg.model}
