"""Historical rejection analysis (KAN-32): why candidates were rejected in the most recent similar requisitions,
where, and which sourcing channels produced the candidates who were accepted."""
from __future__ import annotations

import re
from collections import Counter, defaultdict
from typing import Any

from common.privacy import scrub
from common.stats import channel_suits as _channel_suits, load_channels, rate
from common.similar import similar_requisitions as _similar

LIMIT = 100          # the most recent similar historical requisitions
MIN_CHANNEL_N = 10   # a channel needs this many candidates before it is ranked
MAX_SAMPLE_NOTES = 10

# Reason categories, first match wins. Notes are free text, so they are sorted by keyword.
CATEGORIES = [
    ("Accepted a counter-offer", r"counter-?offer"),
    ("Compensation", r"compensation|salary|package|\bpay\b"),
    ("Notice period / joining date", r"notice period|joining date"),
    ("Relocation / work mode", r"relocat|remote|hybrid|work-mode"),
    ("Role scope", r"scope"),
    ("Competing offer", r"competing|growth path|another offer"),
    ("Job description unclear", r"job description|\bjd\b|vague|unrealistic"),
    ("Poor-fit sourcing channel", r"poor[- ]fit|sourced from a poor|wrong channel"),
    ("Soft skills", r"soft[- ]skill|communicat|interpersonal|ownership|stakeholder|articulat|collaborat|listen|people-management"),
    ("Technical skills", r"technical|system design|coding|problem-solving|skills|golang|technolog|demonstrate|exercise|depth|expertise"),
]
_COMPILED = [(name, re.compile(rx, re.I)) for name, rx in CATEGORIES]


def categorize(text: str | None) -> str:
    return next((name for name, rx in _COMPILED if rx.search(text or "")), "Unclassified")


def similar_requisitions(conn, req: dict[str, Any], limit: int = LIMIT):
    return _similar(conn, req, limit)


_rate = rate


def analyze(conn, reqs: list, requisition: dict[str, Any]) -> dict[str, Any]:
    """Reason, stage and sourcing-channel statistics over the historical requisitions."""
    if not reqs:
        return {"requisitions": 0}
    ids = [r["id"] for r in reqs]
    marks = ",".join("?" * len(ids))
    channels = load_channels(conn)
    cands = {c["id"]: c for c in conn.execute(f"SELECT * FROM candidates WHERE req_id IN ({marks})", ids)}
    by_req = {r["id"]: r for r in reqs}
    events = conn.execute(f"SELECT e.* FROM stage_events e JOIN candidates c ON c.id = e.candidate_id WHERE c.req_id IN ({marks}) ORDER BY e.id", ids).fetchall()
    rejections = conn.execute(f"SELECT j.* FROM rejections j JOIN candidates c ON c.id = j.candidate_id WHERE c.req_id IN ({marks}) ORDER BY j.id", ids).fetchall()

    last = {}
    for e in events:
        last[e["candidate_id"]] = e
    accepted = {cid for cid, e in last.items() if re.search(r"offer", e["stage"], re.I) and re.search(r"accept", e["stage"], re.I)}
    rejected = {j["candidate_id"] for j in rejections}
    category = {j["id"]: categorize(j["reason_code"]) for j in rejections}

    # where candidates are rejected: share of the candidates who reached a stage that were rejected there
    reached: dict[str, set] = defaultdict(set)
    timing = defaultdict(lambda: {"late": [0, 0], "on_time": [0, 0]})  # [closed, rejected]
    for e in events:
        if e["baseline_sla_days"] is None:
            continue
        reached[e["stage"]].add(e["candidate_id"])
        if e["exited_at"] is not None:
            side = timing[e["stage"]]["late" if (e["sla_delay_days"] or 0) > 0 else "on_time"]
            side[0] += 1
            side[1] += e["outcome"] == "Rejected"
    rej_at: dict[str, set] = defaultdict(set)
    reasons_at: dict[str, Counter] = defaultdict(Counter)
    for j in rejections:
        rej_at[j["stage"]].add(j["candidate_id"])
        reasons_at[j["stage"]][category[j["id"]]] += 1
    stages = []
    for stage, who in reached.items():
        t = timing[stage]
        stages.append({"stage": stage, "reached": len(who), "rejected": len(rej_at[stage]), "rejected_pct": _rate(len(rej_at[stage]), len(who)),
                       "rejected_pct_when_sla_missed": _rate(t["late"][1], t["late"][0]), "rejected_pct_when_on_time": _rate(t["on_time"][1], t["on_time"][0]),
                       "top_reasons": [{"reason": k, "count": v} for k, v in reasons_at[stage].most_common(3)]})
    stages.sort(key=lambda s: s["rejected_pct"] or 0, reverse=True)

    # why: reason categories, with one quote each
    total = len(rejections)
    counts = Counter(category.values())
    quote: dict[str, str] = {}
    samples = []
    for j in rejections:
        c = cands[j["candidate_id"]]
        note = scrub(j["reason_code"], c["name"]) or ""
        quote.setdefault(category[j["id"]], note[:180])
        if len(samples) < MAX_SAMPLE_NOTES and j["id"] % max(1, total // MAX_SAMPLE_NOTES) == 0:
            samples.append({"req_id": f"REQ-{c['req_id']:04d}", "candidate_id": f"CAND-{c['id']:04d}", "stage": j["stage"], "category": category[j["id"]], "note": note})
    reasons = [{"reason": k, "count": v, "share_pct": _rate(v, total), "example": quote[k]} for k, v in counts.most_common()]
    offer_declines = Counter(category[j["id"]] for j in rejections if re.search(r"offer", j["stage"], re.I))

    # sourcing channels: who got accepted, who got rejected, and whether the channel suits this requisition
    chan = defaultdict(lambda: {"candidates": 0, "accepted": 0, "rejected": 0, "reasons": Counter()})
    rej_cat_by_cand = defaultdict(Counter)
    for j in rejections:
        rej_cat_by_cand[j["candidate_id"]][category[j["id"]]] += 1
    for cid, c in cands.items():
        b = chan[c["source_channel"]]
        b["candidates"] += 1
        b["accepted"] += cid in accepted
        b["rejected"] += cid in rejected
        b["reasons"].update(rej_cat_by_cand[cid])
    table = []
    for name, b in chan.items():
        ch = channels.get(name)
        table.append({"channel": name, "candidates": b["candidates"], "accepted_pct": _rate(b["accepted"], b["candidates"]), "rejected_pct": _rate(b["rejected"], b["candidates"]),
                      "suits_this_requisition": bool(ch and _channel_suits(ch, requisition)), "top_rejection_reason": b["reasons"].most_common(1)[0][0] if b["reasons"] else None})
    ranked = [t for t in table if t["candidates"] >= MIN_CHANNEL_N]
    best = sorted([t for t in ranked if t["suits_this_requisition"]], key=lambda t: (-(t["accepted_pct"] or 0), t["rejected_pct"] or 0))[:5]
    weakest = sorted(ranked, key=lambda t: (-(t["rejected_pct"] or 0), t["accepted_pct"] or 0))[:3]

    def by_quality(key_of, label):
        agg = defaultdict(lambda: {"candidates": 0, "accepted": 0, "rejected": 0})
        for cid, c in cands.items():
            a = agg[key_of(c)]
            a["candidates"] += 1
            a["accepted"] += cid in accepted
            a["rejected"] += cid in rejected
        return sorted([{label: k, **v, "accepted_pct": _rate(v["accepted"], v["candidates"]), "rejected_pct": _rate(v["rejected"], v["candidates"])} for k, v in agg.items()], key=lambda x: -x["candidates"])

    late_closed = sum(t["late"][0] for t in timing.values()), sum(t["late"][1] for t in timing.values())
    ok_closed = sum(t["on_time"][0] for t in timing.values()), sum(t["on_time"][1] for t in timing.values())
    return {
        "requisitions": len(reqs), "candidates": len(cands), "rejected_candidates": len(rejected), "rejected_pct_of_candidates": _rate(len(rejected), len(cands)),
        "accepted_pct_of_candidates": _rate(len(accepted), len(cands)),
        "reasons_for_rejection": reasons, "stages_by_rejection_rate": stages,
        "offer_decline_reasons": [{"reason": k, "count": v} for k, v in offer_declines.most_common()],
        "channels": sorted(table, key=lambda t: -t["candidates"]), "best_channels_for_this_requisition": best, "highest_rejection_channels": weakest,
        "by_candidate_profile_quality": by_quality(lambda c: c["data_quality"] or "Unknown", "profile_quality"),
        "by_requisition_jd_quality": by_quality(lambda c: by_req[c["req_id"]]["jd_quality"] or "Unknown", "jd_quality"),
        "rejected_pct_at_stage_when_sla_missed": _rate(late_closed[1], late_closed[0]), "rejected_pct_at_stage_when_on_time": _rate(ok_closed[1], ok_closed[0]),
        "sample_rejection_notes": samples,
    }
