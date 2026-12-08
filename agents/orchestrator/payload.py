"""Builds the master payload sent to every downstream agent (KAN-25).

Active (non-historical) requisitions, each with its candidates and their workflow state: per stage the
notes, baseline SLA, current SLA and SLA delay; plus the sourcing channels.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from common.privacy import scrub

DAY = 86400.0
ACTIVE_STATUSES = ("New", "In-Progress")


def _parse(iso: str) -> datetime:
    return datetime.fromisoformat(iso.replace("Z", "+00:00"))


def _days(start: str, end: datetime) -> float:
    return max(0.0, round((end - _parse(start)).total_seconds() / DAY, 2))


AVAILABILITY_LOOKBACK_DAYS, AVAILABILITY_LOOKAHEAD_DAYS = 30, 60


def _interviewers(conn, now: datetime) -> dict[str, Any]:
    """Interviewers (no names: an id and the interview type) with their unavailability windows around today, and the US holidays in that
    span (KAN-38). Interviewers are assumed to be in the USA and unavailable on weekends and on US holidays; times are wall-clock times."""
    start = (now - timedelta(days=AVAILABILITY_LOOKBACK_DAYS)).date().isoformat()
    end = (now + timedelta(days=AVAILABILITY_LOOKAHEAD_DAYS)).date().isoformat()
    try:
        people = conn.execute("SELECT id, interview_type FROM interviewers ORDER BY id").fetchall()
        windows = conn.execute("SELECT interviewer_id, unavailable_from, unavailable_to FROM interviewer_unavailability WHERE unavailable_to >= ? AND unavailable_from <= ? ORDER BY unavailable_from",
                               (start + "T00:00", end + "T23:59")).fetchall()
        holidays = conn.execute("SELECT date, name FROM us_holidays WHERE date BETWEEN ? AND ? ORDER BY date", (start, end)).fetchall()
    except Exception:  # an older database without the interviewer tables
        return {"interviewers": [], "holidays": [], "window": {"from": start, "to": end}}
    by_person: dict[int, list] = {}
    for w in windows:
        by_person.setdefault(w["interviewer_id"], []).append({"from": w["unavailable_from"], "to": w["unavailable_to"]})
    return {"rules": "Interviewers are in the USA and are unavailable on weekends, on US holidays and during their unavailable windows.",
            "window": {"from": start, "to": end}, "holidays": [{"date": h["date"], "name": h["name"]} for h in holidays],
            "interviewers": [{"id": f"INT-{p['id']:04d}", "interview_type": p["interview_type"], "unavailable": by_person.get(p["id"], [])} for p in people]}


def build_master_payload(conn, run_id: str, now: datetime | None = None) -> dict[str, Any]:
    now = now or datetime.now(timezone.utc)
    steps = conn.execute("SELECT id, parent_id, position, name, sla_days FROM sla_steps ORDER BY position, id").fetchall()
    baseline = {s["name"]: s["sla_days"] for s in steps if s["parent_id"] is None}
    rejection_steps = {s["name"] for s in steps if s["parent_id"] is not None}
    flow = [{"step": s["name"], "baseline_sla_days": s["sla_days"],
             "rejection_steps": [c["name"] for c in steps if c["parent_id"] == s["id"]]} for s in steps if s["parent_id"] is None]

    reqs = conn.execute(f"SELECT * FROM requisitions WHERE is_history = 0 AND status IN ({','.join('?' * len(ACTIVE_STATUSES))}) ORDER BY id",
                        ACTIVE_STATUSES).fetchall()
    requisitions = []
    for r in reqs:
        candidates = []
        for c in conn.execute("SELECT * FROM candidates WHERE req_id = ? ORDER BY id", (r["id"],)):
            events = conn.execute("SELECT * FROM stage_events WHERE candidate_id = ? ORDER BY id", (c["id"],)).fetchall()
            workflow = []
            for e in events:
                base = baseline.get(e["stage"])
                state = {"stage": e["stage"], "entered_at": e["entered_at"], "exited_at": e["exited_at"], "outcome": e["outcome"], "notes": scrub(e["feedback"], c["name"]),
                         "baseline_sla_days": e["baseline_sla_days"] if e["baseline_sla_days"] is not None else base,
                         "current_sla_days": e["current_sla_days"], "sla_delay_days": e["sla_delay_days"], "in_progress": e["exited_at"] is None}
                if e["exited_at"] is None and base is not None:  # still open: time so far, as of now
                    state["current_sla_days"] = _days(e["entered_at"], now)
                    state["sla_delay_days"] = round(max(0.0, state["current_sla_days"] - base), 2)
                workflow.append(state)
            last = events[-1] if events else None
            rej = conn.execute("SELECT stage, reason_code, reason_cd, rejected_at FROM rejections WHERE candidate_id = ? ORDER BY id DESC LIMIT 1", (c["id"],)).fetchone()
            rejected = bool(last and (last["outcome"] == "Rejected" or last["stage"] in rejection_steps))
            candidates.append({
                "candidate_id": f"CAND-{c['id']:04d}", "first_name": c["name"].split()[0] if c["name"].split() else "",
                "source_channel": c["source_channel"], "skill_desc": scrub(c["skill_desc"], c["name"]),
                "data_quality": c["data_quality"], "applied_at": c["applied_at"],
                "status": "Rejected" if rejected else "Active", "current_stage": last["stage"] if last else None, "workflow": workflow,
                "rejection": {**dict(rej), "reason_code": scrub(rej["reason_code"], c["name"])} if rej else None,
            })
        requisitions.append({
            "req_id": f"REQ-{r['id']:04d}", "title": r["title"], "job_description": scrub(r["skill_desc"], ""), "role_family": r["role_family"], "level": r["level"],
            "status": r["status"], "opened_at": r["opened_at"], "target_close_days": r["target_close_days"], "num_roles": r["num_roles"],
            "jd_quality": r["jd_quality"], "candidates": candidates,
        })

    channels = []
    for ch in conn.execute("SELECT * FROM sourcing_channels ORDER BY id"):
        levels = [x["level"] for x in conn.execute("SELECT level FROM sourcing_channel_levels WHERE channel_id = ? ORDER BY level", (ch["id"],))]
        channels.append({"name": ch["name"], "category": ch["category"], "role_family": ch["role_family"], "levels": levels, "description": ch["description"]})

    return {"run_id": run_id, "generated_at": now.isoformat().replace("+00:00", "Z"), "sla_flow": flow,
            "requisitions": requisitions, "sourcing_channels": channels, "interviewers": _interviewers(conn, now)}
