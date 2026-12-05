"""Small helpers shared by the history-based agents."""
from __future__ import annotations

from collections import defaultdict
from typing import Any


def rate(n, d):
    """Percentage rounded to one decimal, or None when there is nothing to divide by."""
    return round(100 * n / d, 1) if d else None


def load_channels(conn) -> dict[str, dict[str, Any]]:
    """name -> {"role_family", "levels"} for every sourcing channel."""
    levels: dict[int, list[str]] = defaultdict(list)
    for row in conn.execute("SELECT channel_id, level FROM sourcing_channel_levels"):
        levels[row["channel_id"]].append(row["level"])
    return {c["name"]: {"role_family": c["role_family"], "levels": levels[c["id"]]} for c in conn.execute("SELECT id, name, role_family FROM sourcing_channels")}


def channel_suits(ch: dict[str, Any], requisition: dict[str, Any]) -> bool:
    """Whether a channel serves the requisition's role family and level (always true when no requisition is given)."""
    if not requisition.get("role_family"):
        return True
    return ch["role_family"] in ("Both", requisition["role_family"]) and (not ch["levels"] or requisition.get("level") in ch["levels"])
