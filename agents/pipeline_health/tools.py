"""The tool the Pipeline Health agent calls (KAN-47): how likely is the requisition to miss its target close date?

``assess_fulfillment_risk()`` knows the days left until the target close date. For every active candidate it takes the steps still ahead (the rest of
the current step and every later one) and simulates, 1000 times, how long each step takes (sampled from the days candidates spent in that step in
similar past requisitions) and whether the candidate moves on (the share who did in those requisitions). A trial succeeds when enough candidates are
hired before the target date to fill the requisition's roles. The probability of missing is the share of trials that did not. The random draws are
seeded, so the same data always gives the same answer."""
from __future__ import annotations

import json
import random
import statistics
from collections import Counter
from datetime import datetime, timedelta
from typing import Any

from langchain_core.tools import StructuredTool
from pydantic import BaseModel

from common.stats import rate

from .history import MIN_SAMPLES

TRIALS = 1000
SEED = 47
MIN_REMAINING_DAYS = 0.25     # a step that has already run longer than every past visit still needs a little more time
DEFAULT_PASS = 0.5            # with no history for a step, a candidate is as likely to go on as not
LEADS = 5                     # candidates listed by name


def _parse(iso: str) -> datetime:
    return datetime.fromisoformat(iso.replace("Z", "+00:00"))


class NoArgs(BaseModel):
    pass


class HealthTools:
    def __init__(self, req: dict[str, Any], order: list[str], baseline: dict[str, float | None], history: dict[str, Any], now: datetime):
        self.req, self.order, self.baseline, self.history, self.now = req, order, baseline, history, now
        self.calls: list[tuple[dict, dict]] = []

    # -- inputs ---------------------------------------------------------------------------------------

    def _candidates(self) -> list[dict[str, Any]]:
        index = {s: i for i, s in enumerate(self.order)}
        out = []
        for c in self.req["candidates"]:
            if c["status"] != "Active" or c["current_stage"] not in index:
                continue
            w = next((x for x in c["workflow"] if x["in_progress"]), None)
            out.append({"candidate_id": c["candidate_id"], "stage": c["current_stage"], "idx": index[c["current_stage"]],
                        "elapsed": float((w or {}).get("current_sla_days") or 0.0)})
        return out

    def _duration(self, rng: random.Random, stage: str, elapsed: float = 0.0) -> float:
        samples = self.history["durations"][stage]
        if len(samples) < MIN_SAMPLES:
            base = self.baseline.get(stage) or 1.0
            return max(MIN_REMAINING_DAYS, base - elapsed) if elapsed else base  # no history: assume the step takes its SLA
        if elapsed:
            longer = [d for d in samples if d > elapsed]
            return (rng.choice(longer) - elapsed) if longer else MIN_REMAINING_DAYS
        return rng.choice(samples)

    def _pass(self, stage: str) -> float:
        n = self.history["entered"][stage]
        return self.history["advanced"][stage] / n if n >= MIN_SAMPLES else DEFAULT_PASS

    # -- the assessment ---------------------------------------------------------------------------------

    def assess_fulfillment_risk(self) -> dict[str, Any]:
        req, order, last = self.req, self.order, len(self.order) - 1
        opened = _parse(req["opened_at"])
        target = opened + timedelta(days=req["target_close_days"])
        left = round((target - self.now) / timedelta(days=1), 1)
        cands = self._candidates()
        hired = sum(c["idx"] == last for c in cands)
        needed = max(0, (req["num_roles"] or 1) - hired)
        waiting = [c for c in cands if c["idx"] < last]
        rng = random.Random(SEED)
        misses, hires_in_time = 0, 0
        fill_days: list[float] = []
        per = {c["candidate_id"]: {"hired": 0, "in_time": 0, "days": []} for c in waiting}
        for _ in range(TRIALS):
            finished = []
            for c in waiting:
                t, ok = 0.0, True
                for i in range(c["idx"], last):
                    t += self._duration(rng, order[i], c["elapsed"] if i == c["idx"] else 0.0)
                    if rng.random() > self._pass(order[i]):
                        ok = False
                        break
                if ok:
                    finished.append(t)
                    p = per[c["candidate_id"]]
                    p["hired"] += 1
                    p["days"].append(t)
                    p["in_time"] += t <= left
            finished.sort()
            filled_at = 0.0 if needed == 0 else (finished[needed - 1] if len(finished) >= needed else None)
            if filled_at is None or filled_at > left:
                misses += 1
            if filled_at is not None:
                fill_days.append(filled_at)
            hires_in_time += sum(t <= left for t in finished)
        p_miss = rate(misses, TRIALS)
        leads = sorted(waiting, key=lambda c: -per[c["candidate_id"]]["in_time"])[:LEADS]
        stages = Counter(c["stage"] for c in cands)
        return {
            "requisition": req["req_id"], "roles_to_fill": req["num_roles"], "already_hired": hired, "still_needed": needed,
            "target_close_days": req["target_close_days"], "target_close_date": target.date().isoformat(), "days_remaining": left,
            "overdue": left < 0, "active_candidates": len(cands), "candidates_by_stage": {s: stages[s] for s in order if stages[s]},
            "probability_of_missing_pct": p_miss, "risk_level": "low" if p_miss < 25 else "medium" if p_miss < 60 else "high",
            "expected_hires_before_target": round(hires_in_time / TRIALS, 2),
            "median_days_to_fill": round(statistics.median(fill_days), 1) if fill_days and len(fill_days) > TRIALS / 2 else None,
            "steps_ahead_of_the_leading_candidates": [{"candidate_id": c["candidate_id"], "current_stage": c["stage"], "days_in_step": round(c["elapsed"], 1),
                                                      "remaining_steps": order[c["idx"] + 1:], "chance_hired_before_target_pct": rate(per[c["candidate_id"]]["in_time"], TRIALS),
                                                      "median_days_to_hire_if_hired": round(statistics.median(per[c["candidate_id"]]["days"]), 1) if per[c["candidate_id"]]["days"] else None}
                                                     for c in leads],
            "thin_history_steps": [s for s in order[:-1] if len(self.history["durations"][s]) < MIN_SAMPLES],
            "based_on": {"similar_requisitions": self.history["requisitions"], "past_candidates": self.history["candidates"], "simulated_trials": TRIALS},
        }

    def as_tool(self) -> StructuredTool:
        def run() -> str:
            result = self.assess_fulfillment_risk()
            self.calls.append(({}, result))
            return json.dumps(result, separators=(",", ":"))
        return StructuredTool.from_function(
            func=run, name="assess_fulfillment_risk", args_schema=NoArgs,
            description=("Estimate the probability that this requisition misses its target close date. It knows the days remaining, the steps still ahead of each "
                         "active candidate and how long those steps took in similar past requisitions, and returns the probability of missing, the risk level, "
                         "the expected number of hires before the target date and the candidates most likely to be hired. Call it once."))
