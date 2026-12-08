"""Sourcing-channel success metrics computed from the historical data (KAN-43), so the model reads figures instead of working them out.

"Success" is progressing through to the offer stage: a candidate counts as a success when they reached Offer Extended or any later offer step.
Rates are per sourcing channel and per requisition role type (Engineering / Non-Engineering). Because a rate from a handful of candidates is not
reliable, each channel also gets a 95% lower bound (the Wilson score interval), and channels are ranked by that bound, so a channel needs both
a good rate and enough candidates to rank high."""
from __future__ import annotations

import math
from typing import Any

from common.stats import channel_suits, load_channels, rate

Z = 1.96  # 95%
MIN_CANDIDATES = 10  # below this a channel's figures are flagged as a small sample


def wilson_low(successes: int, n: int) -> float | None:
    """The lower end of the 95% Wilson interval for successes out of n, in percent (None when n is 0)."""
    if n == 0:
        return None
    p = successes / n
    centre = p + Z * Z / (2 * n)
    margin = Z * math.sqrt((p * (1 - p) + Z * Z / (4 * n)) / n)
    return round(100 * (centre - margin) / (1 + Z * Z / n), 1)


def channel_metrics(conn, role_family: str, level: str | None = None) -> dict[str, Any]:
    """Every channel that sourced candidates for historical requisitions of the role type: candidates, how many reached the offer stage, how many
    accepted, the rates, and the 95% lower bound of the offer rate. Sorted best first (by the lower bound, then by candidates)."""
    where, args = "r.is_history = 1 AND r.role_family = ?", [role_family]
    if level:
        where += " AND r.level = ?"
        args.append(level)
    rows = conn.execute(f"""
        SELECT c.source_channel AS channel, COUNT(*) AS candidates,
               SUM(EXISTS (SELECT 1 FROM stage_events e WHERE e.candidate_id = c.id AND e.stage LIKE 'Offer%')) AS reached_offer,
               SUM(EXISTS (SELECT 1 FROM stage_events e WHERE e.candidate_id = c.id AND e.stage LIKE 'Offer Accepted%')) AS accepted
        FROM candidates c JOIN requisitions r ON r.id = c.req_id WHERE {where} GROUP BY c.source_channel""", args).fetchall()
    categories = {r["name"]: r["category"] for r in conn.execute("SELECT name, category FROM sourcing_channels")}
    out = []
    for r in rows:
        n, offers, accepted = r["candidates"], r["reached_offer"] or 0, r["accepted"] or 0
        out.append({"channel": r["channel"], "category": categories.get(r["channel"]), "candidates": n, "reached_offer": offers, "offer_rate_pct": rate(offers, n),
                    "offer_rate_low_pct": wilson_low(offers, n), "accepted": accepted, "acceptance_pct": rate(accepted, n), "small_sample": n < MIN_CANDIDATES})
    out.sort(key=lambda c: (-(c["offer_rate_low_pct"] or 0), -c["candidates"], c["channel"]))
    total = sum(c["candidates"] for c in out)
    offers_all = sum(c["reached_offer"] for c in out)
    return {"role_family": role_family, "level": level, "basis": "historical candidates of requisitions of this role type" + (" and level" if level else ""),
            "success_means": "the candidate reached the offer stage (Offer Extended or later)", "historical_candidates": total,
            "overall_offer_rate_pct": rate(offers_all, total), "channels": out}


def rank_for_requisition(conn, req: dict[str, Any], top_n: int = 5) -> dict[str, Any]:
    """Channels ordered best suited for the requisition: only channels that serve its role family and level, best historical offer rate (lower bound) first.
    Also shows where the channels the requisition's candidates came from rank."""
    metrics = channel_metrics(conn, req["role_family"])
    by_name = {c["channel"]: c for c in metrics["channels"]}
    configured = load_channels(conn)
    cat = {r["name"]: r["category"] for r in conn.execute("SELECT name, category FROM sourcing_channels")}
    suitable = [name for name, cfg in configured.items() if channel_suits(cfg, {"role_family": req["role_family"], "level": req.get("level")})]
    ranked = []
    for name in suitable:
        m = by_name.get(name)
        ranked.append({"channel": name, "category": cat.get(name), "candidates": m["candidates"] if m else 0, "reached_offer": m["reached_offer"] if m else 0,
                       "offer_rate_pct": m["offer_rate_pct"] if m else None, "offer_rate_low_pct": m["offer_rate_low_pct"] if m else None,
                       "acceptance_pct": m["acceptance_pct"] if m else None, "small_sample": m["small_sample"] if m else True,
                       "note": None if m else "no historical candidates for this role type"})
    ranked.sort(key=lambda c: (-(c["offer_rate_low_pct"] if c["offer_rate_low_pct"] is not None else -1), -c["candidates"], c["channel"]))
    for i, c in enumerate(ranked, 1):
        c["rank"] = i
    rank_of = {c["channel"]: c["rank"] for c in ranked}
    used: dict[str, int] = {}
    for cand in req["candidates"]:
        used[cand["source_channel"]] = used.get(cand["source_channel"], 0) + 1
    current = [{"channel": ch, "candidates_in_this_requisition": n, "suits_this_requisition": ch in rank_of, "rank_among_suitable": rank_of.get(ch),
                "offer_rate_pct": by_name.get(ch, {}).get("offer_rate_pct")} for ch, n in sorted(used.items(), key=lambda kv: -kv[1])]
    return {"role_family": req["role_family"], "level": req.get("level"), "ranked_by": "95% lower bound of the offer rate, then candidates (best first)",
            "success_means": metrics["success_means"], "suitable_channels": len(ranked), "top_channels": ranked[:max(1, min(top_n, 10))],
            "channels_used_by_this_requisition": current, "historical_candidates": metrics["historical_candidates"], "overall_offer_rate_pct": metrics["overall_offer_rate_pct"]}
