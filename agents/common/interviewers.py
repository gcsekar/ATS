"""Interviewer rules and availability for the agents (KAN-42), mirroring the middleware (KAN-38 / KAN-41).

Interviewers are in the USA on Pacific time (all times are Pacific wall-clock times), work 08:00-17:00 on working days, and are unavailable on
weekends, on US holidays (the ``us_holidays`` table the middleware fills), inside their unavailability windows and while booked for another interview.
Which interviewer type a step needs depends on the requisition type and the step (the same rules as the Sourcing Flow screen)."""
from __future__ import annotations

import re
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

PACIFIC = ZoneInfo("America/Los_Angeles")
WORKDAY_START, WORKDAY_END = "08:00", "17:00"
INTERVIEW_MINUTES = 60
STEP_MINUTES = 30
FMT = "%Y-%m-%dT%H:%M"

_SCREEN, _CORE, _LEADERSHIP = (re.compile(rx, re.I) for rx in (r"level\s*1\s*screening", r"core\s+skill\s+interview", r"leadership|soft\s+skills"))


def interview_type_for(role_family: str | None, stage: str | None) -> str | None:
    """'Engineering', 'Non-Engineering' or None (no interviewer needed) for a requisition's role family and the step an interview is for."""
    if not stage or not (_SCREEN.search(stage) or _CORE.search(stage) or _LEADERSHIP.search(stage)):
        return None
    if role_family == "Engineering":
        return "Engineering" if _CORE.search(stage) else "Non-Engineering"
    return "Non-Engineering"


def pacific_now(now: datetime) -> datetime:
    """A moment (any time zone) as a naive Pacific wall-clock time, the form the interviewer tables use."""
    now = now if now.tzinfo else now.replace(tzinfo=timezone.utc)
    return now.astimezone(PACIFIC).replace(tzinfo=None)


def to_pacific(iso: str) -> datetime:
    """An ISO timestamp from the database (UTC, 'Z' or offset) as a naive Pacific wall-clock time."""
    return pacific_now(datetime.fromisoformat(iso.replace("Z", "+00:00")))


def load_holidays(conn) -> set[str]:
    try:
        return {r["date"] for r in conn.execute("SELECT date FROM us_holidays")}
    except Exception:  # an older database without the table: no holidays known
        return set()


def load_pool(conn, interview_type: str) -> list[dict]:
    """Interviewers of a type with their unavailability windows and booked interviews, as (start, end) datetimes. Names are not included."""
    try:
        people = conn.execute("SELECT id FROM interviewers WHERE interview_type = ? ORDER BY id", (interview_type,)).fetchall()
        windows = conn.execute("SELECT interviewer_id, unavailable_from, unavailable_to FROM interviewer_unavailability").fetchall()
        booked = conn.execute("SELECT interviewer_id, starts_at, ends_at FROM interviews").fetchall()
    except Exception:  # an older database without the interviewer tables
        return []
    busy: dict[int, list[tuple[datetime, datetime]]] = {p["id"]: [] for p in people}
    for r in windows:
        if r["interviewer_id"] in busy:
            busy[r["interviewer_id"]].append((datetime.strptime(r["unavailable_from"], FMT), datetime.strptime(r["unavailable_to"], FMT)))
    for r in booked:
        if r["interviewer_id"] in busy:
            busy[r["interviewer_id"]].append((datetime.strptime(r["starts_at"], FMT), datetime.strptime(r["ends_at"], FMT)))
    return [{"id": f"INT-{p['id']:04d}", "busy": sorted(busy[p["id"]])} for p in people]


def is_working_day(d: date, holidays: set[str]) -> bool:
    return d.weekday() < 5 and d.isoformat() not in holidays


def earliest_slot(person: dict, after: datetime, holidays: set[str], minutes: int = INTERVIEW_MINUTES, max_days: int = 45) -> tuple[datetime, datetime] | None:
    """The first interview slot (``minutes`` long, on the half hour, inside the working day) for an interviewer at or after ``after``."""
    h0, m0 = map(int, WORKDAY_START.split(":"))
    h1, m1 = map(int, WORKDAY_END.split(":"))
    day = after.date()
    for _ in range(max_days):
        if is_working_day(day, holidays):
            start = datetime(day.year, day.month, day.day, h0, m0)
            end_of_day = datetime(day.year, day.month, day.day, h1, m1)
            if after > start:  # round the moment up to the next half hour
                extra = (after - start).total_seconds() / 60
                start += timedelta(minutes=((int(extra) + STEP_MINUTES - 1) // STEP_MINUTES) * STEP_MINUTES)
            while start + timedelta(minutes=minutes) <= end_of_day:
                end = start + timedelta(minutes=minutes)
                if not any(b0 < end and b1 > start for b0, b1 in person["busy"]):
                    return start, end
                start += timedelta(minutes=STEP_MINUTES)
        day += timedelta(days=1)
    return None
