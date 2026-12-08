"""Historical stage behaviour for the Pipeline Health agent (KAN-47): how long candidates stayed in each step and how many moved on, in the most
recent similar requisitions. The risk tool samples from these figures."""
from __future__ import annotations

import statistics
from collections import defaultdict
from typing import Any

from common.similar import similar_requisitions
from common.stats import rate

MIN_SAMPLES = 5  # fewer completed visits than this and a step's history is flagged as thin


def stage_history(conn, req: dict[str, Any], order: list[str]) -> dict[str, Any]:
    """For each step of the main flow (``order``): the days candidates spent in it (completed visits only), how many entered it and how many went on
    to a later step. Historical requisitions are the most recent ones for a similar role (same title first)."""
    reqs, match = similar_requisitions(conn, req)
    out: dict[str, Any] = {"requisitions": len(reqs), **match, "candidates": 0, "durations": {s: [] for s in order}, "entered": {s: 0 for s in order},
                           "advanced": {s: 0 for s in order}}
    if not reqs:
        return out
    marks = ",".join("?" * len(reqs))
    rows = conn.execute(f"SELECT e.candidate_id, e.stage, e.current_sla_days, e.exited_at FROM stage_events e JOIN candidates c ON c.id = e.candidate_id "
                        f"WHERE c.req_id IN ({marks}) ORDER BY e.id", [r["id"] for r in reqs]).fetchall()
    index = {s: i for i, s in enumerate(order)}
    furthest: dict[int, int] = defaultdict(lambda: -1)
    for r in rows:
        i = index.get(r["stage"])
        if i is None:
            continue  # a rejection step
        furthest[r["candidate_id"]] = max(furthest[r["candidate_id"]], i)
        if r["exited_at"] is not None and r["current_sla_days"] is not None:
            out["durations"][r["stage"]].append(float(r["current_sla_days"]))
    out["candidates"] = len(furthest)
    for top in furthest.values():
        for i, s in enumerate(order):
            if top >= i:
                out["entered"][s] += 1
            if top >= i + 1:
                out["advanced"][s] += 1
    return out


def summarize(history: dict[str, Any], order: list[str], baseline: dict[str, float | None]) -> list[dict[str, Any]]:
    """One line per step: what history says, for the model to read."""
    rows = []
    for s in order:
        d = history["durations"][s]
        rows.append({"stage": s, "baseline_sla_days": baseline.get(s), "historical_median_days": round(statistics.median(d), 1) if d else None,
                     "historical_visits": len(d), "historical_pass_rate_pct": rate(history["advanced"][s], history["entered"][s]),
                     "thin_history": len(d) < MIN_SAMPLES and s != order[-1]})
    return rows
