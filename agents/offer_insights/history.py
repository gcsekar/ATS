"""Historical offer analysis (KAN-34): how offers were accepted or declined in the most recent similar requisitions,
why candidates declined, how long they took, and whether the sourcing channel mattered."""
from __future__ import annotations

import re
import statistics
from collections import Counter, defaultdict
from typing import Any

from common.privacy import scrub
from common.similar import similar_requisitions as _similar
from common.stats import channel_suits, load_channels, rate

LIMIT = 100
MIN_CHANNEL_N = 10   # a channel needs this many decided offers before it is ranked
MAX_SAMPLE_NOTES = 10

# Why an offer was declined. First match wins; notes are free text, so they are sorted by keyword.
CATEGORIES = [
    ("Counter-offer from current employer", r"counter-?offer"),
    ("Compensation", r"compensation|salary|package|\bpay\b|bonus|equity"),
    ("Timing (notice period / joining date)", r"notice period|joining date|timing|start date|too slow|took too long"),
    ("Better work environment / culture", r"relocat|remote|hybrid|work-mode|work mode|environment|culture|work-life|flexib|\bteam\b|commute"),
    ("Competing offer / better growth", r"competing|growth|another offer|other offer|career"),
    ("Role scope", r"scope|responsibilit|seniority|title"),
]
_COMPILED = [(name, re.compile(rx, re.I)) for name, rx in CATEGORIES]
EXTENDED, ACCEPTED, DECLINED = (re.compile(rx, re.I) for rx in (r"offer.*extend", r"offer.*accept", r"offer.*reject"))


def categorize(text: str | None) -> str:
    return next((name for name, rx in _COMPILED if rx.search(text or "")), "Other")


def similar_requisitions(conn, req: dict[str, Any], limit: int = LIMIT):
    return _similar(conn, req, limit)


def offers_of(events: list, rejections: list) -> dict[int, dict[str, Any]]:
    """candidate_id -> {"outcome": accepted | declined | pending, "event": the Offer Extended event, "reason": decline note}
    for every candidate who was extended an offer."""
    by_cand: dict[int, list] = defaultdict(list)
    for e in events:
        by_cand[e["candidate_id"]].append(e)
    reasons = {j["candidate_id"]: j["reason_code"] for j in rejections if re.search(r"offer", j["stage"], re.I)}
    out = {}
    for cid, evs in by_cand.items():
        ext = next((e for e in evs if EXTENDED.search(e["stage"])), None)
        if ext is None:
            continue
        if any(ACCEPTED.search(e["stage"]) for e in evs):
            outcome = "accepted"
        elif cid in reasons or any(DECLINED.search(e["stage"]) for e in evs):
            outcome = "declined"
        else:
            outcome = "pending"
        out[cid] = {"outcome": outcome, "event": ext, "reason": reasons.get(cid)}
    return out


def _days(events: list) -> dict[str, Any]:
    taken = [e["current_sla_days"] for e in events if e["current_sla_days"] is not None]
    late = [e for e in events if (e["sla_delay_days"] or 0) > 0]
    return {"decided": len(events), "median_days_to_decision": round(statistics.median(taken), 1) if taken else None,
            "pct_past_offer_sla": rate(len(late), len(events))}


def analyze(conn, reqs: list, requisition: dict[str, Any]) -> dict[str, Any]:
    """Acceptance, decline-reason, timing and channel statistics over the historical requisitions."""
    if not reqs:
        return {"requisitions": 0}
    ids = [r["id"] for r in reqs]
    marks = ",".join("?" * len(ids))
    channels = load_channels(conn)
    cands = {c["id"]: c for c in conn.execute(f"SELECT * FROM candidates WHERE req_id IN ({marks})", ids)}
    by_req = {r["id"]: r for r in reqs}
    events = conn.execute(f"SELECT e.* FROM stage_events e JOIN candidates c ON c.id = e.candidate_id WHERE c.req_id IN ({marks}) ORDER BY e.id", ids).fetchall()
    rejections = conn.execute(f"SELECT j.* FROM rejections j JOIN candidates c ON c.id = j.candidate_id WHERE c.req_id IN ({marks}) ORDER BY j.id", ids).fetchall()
    offers = offers_of(events, rejections)
    decided = {cid: o for cid, o in offers.items() if o["outcome"] != "pending"}
    n_acc = sum(o["outcome"] == "accepted" for o in decided.values())

    # why offers were declined
    declined = {cid: o for cid, o in offers.items() if o["outcome"] == "declined"}
    cat = {cid: categorize(o["reason"]) for cid, o in declined.items()}
    counts = Counter(cat.values())
    quote: dict[str, str] = {}
    samples = []
    for cid, o in declined.items():
        c = cands[cid]
        note = scrub(o["reason"], c["name"]) or ""
        quote.setdefault(cat[cid], note[:180])
        if len(samples) < MAX_SAMPLE_NOTES and cid % max(1, len(declined) // MAX_SAMPLE_NOTES) == 0:
            samples.append({"req_id": f"REQ-{c['req_id']:04d}", "candidate_id": f"CAND-{c['id']:04d}", "category": cat[cid], "note": note})
    decline_reasons = [{"reason": k, "count": v, "share_pct": rate(v, len(declined)), "example": quote[k]} for k, v in counts.most_common()]

    # how long the decision took, and whether a slow offer stage went with more declines
    closed = [o["event"] for o in decided.values()]
    late = [o for o in decided.values() if (o["event"]["sla_delay_days"] or 0) > 0]
    on_time = [o for o in decided.values() if (o["event"]["sla_delay_days"] or 0) == 0]
    timing = {
        "accepted": _days([o["event"] for o in decided.values() if o["outcome"] == "accepted"]),
        "declined": _days([o["event"] for o in decided.values() if o["outcome"] == "declined"]),
        "baseline_offer_sla_days": next((e["baseline_sla_days"] for e in closed if e["baseline_sla_days"] is not None), None),
        "acceptance_pct_when_offer_sla_missed": rate(sum(o["outcome"] == "accepted" for o in late), len(late)), "offers_when_sla_missed": len(late),
        "acceptance_pct_when_offer_on_time": rate(sum(o["outcome"] == "accepted" for o in on_time), len(on_time)), "offers_when_on_time": len(on_time),
    }

    # does the sourcing channel matter?
    chan = defaultdict(lambda: {"offers": 0, "accepted": 0, "declined": 0, "reasons": Counter()})
    for cid, o in decided.items():
        b = chan[cands[cid]["source_channel"]]
        b["offers"] += 1
        b["accepted"] += o["outcome"] == "accepted"
        b["declined"] += o["outcome"] == "declined"
        if o["outcome"] == "declined":
            b["reasons"][cat[cid]] += 1
    table = [{"channel": name, "decided_offers": b["offers"], "accepted_pct": rate(b["accepted"], b["offers"]), "declined_pct": rate(b["declined"], b["offers"]),
              "suits_this_requisition": bool(channels.get(name) and channel_suits(channels[name], requisition)),
              "top_decline_reason": b["reasons"].most_common(1)[0][0] if b["reasons"] else None} for name, b in chan.items()]
    ranked = [t for t in table if t["decided_offers"] >= MIN_CHANNEL_N]
    best = sorted(ranked, key=lambda t: (-(t["accepted_pct"] or 0), -t["decided_offers"]))[:5]
    worst = sorted(ranked, key=lambda t: ((t["accepted_pct"] or 0), -t["decided_offers"]))[:3]
    spread = (max(t["accepted_pct"] for t in ranked) - min(t["accepted_pct"] for t in ranked)) if len(ranked) > 1 else None

    def by(key_of, label):
        agg = defaultdict(lambda: [0, 0])
        for cid, o in decided.items():
            a = agg[key_of(cands[cid])]
            a[0] += 1
            a[1] += o["outcome"] == "accepted"
        return sorted([{label: k, "decided_offers": n, "accepted_pct": rate(a, n)} for k, (n, a) in agg.items()], key=lambda x: -x["decided_offers"])

    return {
        "requisitions": len(reqs), "candidates": len(cands), "offers_extended": len(offers), "decided_offers": len(decided), "pending_offers": len(offers) - len(decided),
        "accepted": n_acc, "declined": len(decided) - n_acc, "acceptance_pct_of_decided_offers": rate(n_acc, len(decided)),
        "offers_per_100_candidates": round(100 * len(offers) / len(cands), 1) if cands else None,
        "decline_reasons": decline_reasons, "timing": timing,
        "channels": sorted(table, key=lambda t: -t["decided_offers"]), "best_channels_by_acceptance": best, "lowest_acceptance_channels": worst,
        "channel_acceptance_spread_points": round(spread, 1) if spread is not None else None,
        "by_candidate_profile_quality": by(lambda c: c["data_quality"] or "Unknown", "profile_quality"),
        "by_level": by(lambda c: by_req[c["req_id"]]["level"], "level"),
        "sample_decline_notes": samples,
    }
