"""How much of a run is sent to LangSmith (only when LANGSMITH_TRACING is on).

"full" sends everything, which for a run over several requisitions can be one upload of close to a megabyte
(the master payload is recorded at every graph step) and may time out on a slow connection. "compact" keeps the
structure of every trace (steps, models, token usage, timings, errors) but shortens long text and long lists.
"""
from __future__ import annotations

from typing import Any

MAX_TEXT = 1000   # characters kept of any one string
MAX_ITEMS = 5     # items kept of any one list
MAX_DEPTH = 8


def shrink(value: Any, depth: int = 0) -> Any:
    """A copy of ``value`` with long strings and lists shortened; the omitted amount is stated in the text."""
    if isinstance(value, str):
        return value if len(value) <= MAX_TEXT else f"{value[:MAX_TEXT]}… [{len(value) - MAX_TEXT} more characters omitted from the trace]"
    if depth >= MAX_DEPTH:
        return "[deeper content omitted from the trace]" if isinstance(value, (dict, list, tuple)) else value
    if isinstance(value, dict):
        return {k: shrink(v, depth + 1) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        kept = [shrink(v, depth + 1) for v in value[:MAX_ITEMS]]
        if len(value) > MAX_ITEMS:
            kept.append(f"[{len(value) - MAX_ITEMS} more items omitted from the trace]")
        return kept
    return value


def tracing_on() -> bool:
    from langsmith.utils import tracing_is_enabled
    return bool(tracing_is_enabled())


def configure(mode: str) -> bool:
    """Applies the trace mode to the LangSmith client used by LangChain / LangGraph. Returns whether tracing is on.
    Safe to call before every run: it also switches back to full traces."""
    if not tracing_on():
        return False
    from langsmith import Client
    from langsmith.run_trees import configure as configure_client
    configure_client(client=Client(hide_inputs=shrink, hide_outputs=shrink) if mode == "compact" else Client())
    return True
