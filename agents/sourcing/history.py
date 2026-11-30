"""Historical data for the sourcing agent (KAN-26): the most recent similar requisitions and what they show."""
from __future__ import annotations

import re
from collections import Counter, defaultdict
from typing import Any

from common.privacy import scrub

LIMIT = 50
GENERIC = {"engineer", "engineering", "manager", "senior", "junior", "lead", "specialist", "analyst", "and", "of", "the", "agile", "technical"}
MAX_SAMPLE_NOTES = 12


def _tokens(title: str) -> set[str]:
    return {t for t in re.findall(r"[a-z0-9+#]+", title.lower()) if t not in GENERIC and len(t) > 1}


def similar_requisitions(conn, req: dict[str, Any], limit: int = LIMIT) -> tuple[list, dict[str, int]]:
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


def _day(x):
    return None if x is None else round(float(x), 2)


def analyze(conn, reqs: list, requisition: dict[str, Any]) -> dict[str, Any]:
    """Aggregates stage, quality, channel and reason statistics over the historical requisitions."""
    if not reqs:
        return {"requisitions": 0}
    ids = [r["id"] for r in reqs]
    marks = ",".join("?" * len(ids))
    channels = {c["name"]: c for c in conn.execute("SELECT name, role_family FROM sourcing_channels")}
    cands = {c["id"]: c for c in conn.execute(f"SELECT * FROM candidates WHERE req_id IN ({marks})", ids)}
    by_req = {r["id"]: r for r in reqs}
    events = conn.execute(f"SELECT e.* FROM stage_events e JOIN candidates c ON c.id = e.candidate_id WHERE c.req_id IN ({marks}) ORDER BY e.id", ids).fetchall()
    rejections = conn.execute(f"SELECT j.* FROM rejections j JOIN candidates c ON c.id = j.candidate_id WHERE c.req_id IN ({marks})", ids).fetchall()

    last = {}
    for e in events:
        last[e["candidate_id"]] = e
    accepted_stage = {e["stage"] for e in events if re.search(r"offer", e["stage"], re.I) and re.search(r"accept", e["stage"], re.I)}
    accepted = {cid for cid, e in last.items() if e["stage"] in accepted_stage}
    rejected = {j["candidate_id"] for j in rejections}

    # stage statistics (closed main-step stages only: those with a baseline SLA)
    st: dict[str, dict] = defaultdict(lambda: {"closed": 0, "delayed": 0, "delay_sum": 0.0, "rejected": 0, "taken_sum": 0.0, "baseline": None})
    delay_reasons: Counter = Counter()
    samples: list[dict] = []
    for e in events:
        if e["exited_at"] is None or e["baseline_sla_days"] is None:
            continue
        s = st[e["stage"]]
        s["closed"] += 1
        s["baseline"] = e["baseline_sla_days"]
        s["taken_sum"] += e["current_sla_days"] or 0
        if (e["sla_delay_days"] or 0) > 0:
            s["delayed"] += 1
            s["delay_sum"] += e["sla_delay_days"]
            m = re.search(r"SLA:\s*(.+?)(?:\.\s|\.$|$)", e["feedback"] or "")
            if m:
                reason = m.group(1).strip().lower()
                delay_reasons[reason.split(":")[0] if ":" in reason else " ".join(reason.split()[:6])] += 1
        if e["outcome"] == "Rejected":
            s["rejected"] += 1
    stages = [{"stage": k, "baseline_sla_days": v["baseline"], "closed": v["closed"], "delayed_pct": round(100 * v["delayed"] / v["closed"], 1),
               "avg_delay_days_when_delayed": _day(v["delay_sum"] / v["delayed"]) if v["delayed"] else 0, "avg_days_taken": _day(v["taken_sum"] / v["closed"]),
               "rejected_pct": round(100 * v["rejected"] / v["closed"], 1)} for k, v in st.items()]
    stages.sort(key=lambda x: (x["delayed_pct"] * (x["avg_delay_days_when_delayed"] or 0), x["rejected_pct"]), reverse=True)

    # outcomes by requisition quality, candidate profile quality and channel fit
    def rate(n, d):
        return round(100 * n / d, 1) if d else None

    jd = defaultdict(lambda: {"requisitions": 0, "fulfilled": 0, "candidates": 0, "accepted": 0, "rejected": 0})
    for r in reqs:
        jd[r["jd_quality"] or "Unknown"]["requisitions"] += 1
        jd[r["jd_quality"] or "Unknown"]["fulfilled"] += r["status"] == "Fulfilled"
    prof = defaultdict(lambda: {"candidates": 0, "accepted": 0, "rejected": 0})
    fit = defaultdict(lambda: {"candidates": 0, "accepted": 0, "rejected": 0})
    chan = defaultdict(lambda: {"candidates": 0, "accepted": 0, "rejected": 0})
    for cid, c in cands.items():
        r = by_req[c["req_id"]]
        ch = channels.get(c["source_channel"])
        right = bool(ch and (ch["role_family"] in ("Both", r["role_family"])))
        for bucket in (jd[r["jd_quality"] or "Unknown"], prof[c["data_quality"] or "Unknown"], fit["right" if right else "wrong"], chan[c["source_channel"]]):
            bucket["candidates"] += 1
            bucket["accepted"] += cid in accepted
            bucket["rejected"] += cid in rejected

    def table(d, key):
        out = [{key: k, **v, "accepted_pct": rate(v["accepted"], v["candidates"]), "rejected_pct": rate(v["rejected"], v["candidates"])} for k, v in d.items()]
        return sorted(out, key=lambda x: -x["candidates"])

    jd_table = table(jd, "jd_quality")
    for row in jd_table:
        row["fulfilled_pct"] = rate(row["fulfilled"], row["requisitions"])

    # why candidates were rejected, from the stored rejection reasons
    reasons: Counter = Counter()
    for j in rejections:
        c = cands[j["candidate_id"]]
        text = scrub(j["reason_code"], c["name"]) or ""
        text = re.sub(r"^Rejected at [^.]*\.\s*", "", text)
        first = c["name"].split()[0] if c["name"].split() else ""
        if first:  # group identical reasons whichever candidate they mention
            text = re.sub(rf"\b{re.escape(first)}\b", "the candidate", text)
        reasons[text.split(". ")[0][:110]] += 1
        if len(samples) < MAX_SAMPLE_NOTES and (j["id"] % max(1, len(rejections) // MAX_SAMPLE_NOTES) == 0):
            samples.append({"req_id": f"REQ-{c['req_id']:04d}", "candidate_id": f"CAND-{c['id']:04d}", "stage": j["stage"], "note": scrub(j["reason_code"], c["name"])})

    n_fulfilled = sum(r["status"] == "Fulfilled" for r in reqs)
    return {
        "requisitions": len(reqs), "candidates": len(cands), "fulfilled_pct": rate(n_fulfilled, len(reqs)),
        "avg_candidates_per_requisition": round(len(cands) / len(reqs), 1), "accepted_pct_of_candidates": rate(len(accepted), len(cands)),
        "rejected_pct_of_candidates": rate(len(rejected), len(cands)),
        "by_stage_worst_first": stages, "by_requisition_jd_quality": jd_table, "by_candidate_profile_quality": table(prof, "profile_quality"),
        "by_channel_fit": table(fit, "channel_fit"), "top_channels": table(chan, "channel")[:8],
        "top_sla_delay_reasons": [{"reason": k, "count": v} for k, v in delay_reasons.most_common(6)],
        "top_rejection_reasons": [{"reason": k, "count": v} for k, v in reasons.most_common(8)],
        "sample_rejection_notes": samples,
    }
