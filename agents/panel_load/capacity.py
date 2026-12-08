"""Interviewer capacity for the Panel Load agent (KAN-38, KAN-42): how many interviewers of the right type can interview on each coming working day,
so slow interview stages can be explained by (or ruled out as) a lack of available interviewers."""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any

WORKING_DAYS_AHEAD = 10
DAY_START, DAY_END = "08:00", "17:00"  # the working day (Pacific time): a window that covers all of it makes the interviewer unavailable that day


def _covers_business_day(windows: list[dict], day: str) -> bool:
    return any(w["from"] <= f"{day}T{DAY_START}" and w["to"] >= f"{day}T{DAY_END}" for w in windows)


def summarize(interviewers: dict[str, Any], role_family: str, now: datetime) -> dict[str, Any]:
    """The interviewers whose interview type matches the requisition's role family, and how many of them are available on each of the next
    working days (weekends, US holidays and unavailable windows excluded). Names are never included."""
    people = [i for i in interviewers.get("interviewers", []) if i["interview_type"] == role_family]
    holidays = {h["date"] for h in interviewers.get("holidays", [])}
    days, d = [], now.date()
    while len(days) < WORKING_DAYS_AHEAD:
        d += timedelta(days=1)
        if d.weekday() < 5 and d.isoformat() not in holidays:
            days.append(d.isoformat())
    by_day = [{"date": day, "available": sum(not _covers_business_day(p["unavailable"], day) for p in people)} for day in days]
    horizon = f"{days[-1]}T23:59"
    soon = [{"interviewer": p["id"], "from": w["from"], "to": w["to"]} for p in people for w in p["unavailable"] if w["to"] >= now.strftime("%Y-%m-%dT%H:%M") and w["from"] <= horizon]
    return {"interview_type": role_family, "interviewers_of_this_type": len(people),
            "available_per_working_day": by_day, "fewest_available": min((x["available"] for x in by_day), default=None),
            "working_days_with_nobody": sum(x["available"] == 0 for x in by_day),
            "holidays_in_the_period": sorted(h for h in holidays if days[0] <= h <= days[-1]) if days else [],
            "unavailable_windows_coming_up": soon,
            "note": "Interviewers are in the USA, unavailable on weekends and US holidays; a day counts as unavailable for someone only when a window covers the working day, 08:00-17:00 Pacific time."}
