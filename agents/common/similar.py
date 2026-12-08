"""Finding the most recent historical requisitions for a similar role (shared by the agents that use history)."""
from __future__ import annotations

import re
from typing import Any

GENERIC = {"engineer", "engineering", "manager", "senior", "junior", "lead", "specialist", "analyst", "and", "of", "the", "agile", "technical"}


def _tokens(title: str) -> set[str]:
    return {t for t in re.findall(r"[a-z0-9+#]+", title.lower()) if t not in GENERIC and len(t) > 1}


def similar_requisitions(conn, req: dict[str, Any], limit: int = 100) -> tuple[list, dict[str, int]]:
    """Most recent historical requisitions for a similar role: same title first, then related roles in the same
    role family (shared key words in the title, or the same level). Returns (rows, {"same_title": n, "related": m})."""
    rows = conn.execute("SELECT * FROM requisitions WHERE is_history = 1 AND role_family = ? ORDER BY opened_at DESC, id DESC", (req["role_family"],)).fetchall()
    title, want = req["title"].strip().lower(), _tokens(req["title"])
    same = [r for r in rows if r["title"].strip().lower() == title][:limit]
    related = []
    if len(same) < limit:
        taken = {r["id"] for r in same}
        related = [r for r in rows if r["id"] not in taken and ((want & _tokens(r["title"])) or r["level"] == req["level"])][: limit - len(same)]
    return same + related, {"same_title": len(same), "related": len(related)}


def family_requisitions(conn, req: dict[str, Any]) -> list:
    """Every historical requisition of the role family: one common baseline for all requisitions of that family, so that rates are
    comparable across requisitions (the similar-role group from similar_requisitions varies per requisition and is context only)."""
    return conn.execute("SELECT * FROM requisitions WHERE is_history = 1 AND role_family = ? ORDER BY opened_at DESC, id DESC", (req["role_family"],)).fetchall()
