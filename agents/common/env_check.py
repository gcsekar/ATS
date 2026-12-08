"""Warnings about missing API keys, so a run does not fail halfway with an unclear provider error (never raises)."""
from __future__ import annotations

import os
from collections import defaultdict
from pathlib import Path
from typing import Iterable

from .tiers import ModelSpec

ENV_FILE = Path(__file__).resolve().parent.parent / ".env"
KEY_OF = {"anthropic": "ANTHROPIC_API_KEY", "openai": "OPENAI_API_KEY"}
ON = {"true", "1", "yes", "on"}


def _env(name: str) -> str:
    return (os.environ.get(name) or "").strip()


def llm_key_warnings(models: dict[str, Iterable[ModelSpec | None]]) -> list[str]:
    """One warning for each provider whose API key is not set, naming the agents that would use it. ``models`` maps an agent
    (or "orchestrator") to the model specs it will call."""
    users: dict[str, set[str]] = defaultdict(set)
    for who, specs in models.items():
        for s in specs:
            if s is not None:
                users[s.provider].add(who)
    out = []
    for provider, who in sorted(users.items()):
        key = KEY_OF.get(provider)
        names = ", ".join(sorted(who))
        if key is None:
            out.append(f"the {provider!r} provider used by {names} has no known API key variable; check that its key is set in agents/.env")
        elif not _env(key):
            out.append(f"{key} is not set in agents/.env, but {names} will call {provider} models, so those calls will fail")
    return out


def tracing_warnings() -> list[str]:
    """LangSmith tracing is on but there is no LangSmith key."""
    on = (_env("LANGSMITH_TRACING") or _env("LANGCHAIN_TRACING_V2")).lower() in ON
    if on and not (_env("LANGSMITH_API_KEY") or _env("LANGCHAIN_API_KEY")):
        return ["LANGSMITH_TRACING is on but LANGSMITH_API_KEY is not set in agents/.env; the run will not be traced (set the key, or set LANGSMITH_TRACING=false)"]
    return []


def env_warnings(models: dict[str, Iterable[ModelSpec | None]]) -> list[str]:
    out = [] if ENV_FILE.exists() else ["agents/.env not found (copy agents/.env.example); keys exported in the shell are used instead"]
    return out + llm_key_warnings(models) + tracing_warnings()
