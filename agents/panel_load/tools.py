"""The tool the Panel Load agent calls (KAN-42): who can interview a candidate soon, given the SLA time the candidate has left.

``find_available_interviewers(candidate_id, step)`` looks up the candidate (the current step or the next one), works out which interviewer type
that step needs from the requisition type, queries the interviewers in the database, and finds for each of them the next free one-hour slot
(not on a weekend or US holiday, not in an unavailability window, not already booked, inside 08:00-17:00 Pacific). It knows the days left in the
candidate's current SLA step, so it reports whether the best slot falls before the SLA deadline, and the next best interviewers."""
from __future__ import annotations

import json
from datetime import datetime, timedelta
from typing import Any, Literal

from langchain_core.tools import StructuredTool
from pydantic import BaseModel, Field

from common.interviewers import FMT, earliest_slot, interview_type_for, load_holidays, load_pool

TOP_OPTIONS = 3


class FindArgs(BaseModel):
    candidate_id: str = Field(description="A candidate id from at_risk_candidates, for example CAND-0064.")
    step: Literal["current", "next"] = Field(description='"current": the interview for the step the candidate is in now; "next": the interview for the step they move to.')


class PanelTools:
    def __init__(self, conn, role_family: str, candidates: list[dict[str, Any]], now_pt: datetime):
        self.conn, self.role_family, self.now = conn, role_family, now_pt
        self.by_id = {c["candidate_id"]: c for c in candidates}
        self.holidays = load_holidays(conn)
        self._pools: dict[str, list[dict]] = {}
        self.calls: list[tuple[dict, dict]] = []

    def _pool(self, interview_type: str) -> list[dict]:
        if interview_type not in self._pools:
            self._pools[interview_type] = load_pool(self.conn, interview_type)
        return self._pools[interview_type]

    def find_available_interviewers(self, candidate_id: str, step: str) -> dict[str, Any]:
        c = self.by_id.get(candidate_id)
        if c is None:
            return {"candidate_id": candidate_id, "error": "not one of the at-risk candidates"}
        stage = c["current_stage"] if step == "current" else c.get("next_stage")
        needed = interview_type_for(self.role_family, stage)
        out: dict[str, Any] = {"candidate_id": candidate_id, "step": step, "step_name": stage, "interview_type_needed": needed,
                               "sla_days_remaining_in_current_step": c["days_remaining"], "sla_deadline": c["sla_deadline"]}
        if not needed:
            return {**out, "interviewer_needed": False, "note": f"{stage or 'There is no next step'} needs no interviewer"}
        pool = self._pool(needed)
        out["interviewer_needed"] = True
        out["interviewers_of_type"] = len(pool)
        if not pool:
            return {**out, "earliest_slot": None, "note": f"There are no {needed} interviewers at all"}
        deadline = datetime.strptime(c["sla_deadline"], FMT)
        slots = []
        for person in pool:
            slot = earliest_slot(person, self.now, self.holidays)
            if slot:
                slots.append((slot[0], slot[1], person["id"]))
        slots.sort()
        if not slots:
            return {**out, "interviewers_free_before_deadline": 0, "earliest_slot": None, "note": f"No {needed} interviewer has a free slot in the next 45 days"}
        fmt = lambda s: {"interviewer": s[2], "start": s[0].strftime(FMT), "end": s[1].strftime(FMT), "days_from_now": round((s[0] - self.now) / timedelta(days=1), 1)}
        best = fmt(slots[0])
        return {**out, "interviewers_free_before_deadline": sum(s[0] <= deadline for s in slots), "earliest_slot": {**best, "before_sla_deadline": slots[0][0] <= deadline},
                "next_best": [fmt(s) for s in slots[1:1 + TOP_OPTIONS]]}

    def as_tool(self) -> StructuredTool:
        def run(candidate_id: str, step: str) -> str:
            result = self.find_available_interviewers(candidate_id, step)
            self.calls.append(({"candidate_id": candidate_id, "step": step}, result))
            return json.dumps(result, separators=(",", ":"))
        return StructuredTool.from_function(
            func=run, name="find_available_interviewers", args_schema=FindArgs,
            description=("Find the interviewers who could interview an at-risk candidate soon. Gives the interviewer type the step needs, how many interviewers of "
                         "that type have a free slot before the candidate's SLA deadline, the earliest free slot and the next best options, using the days "
                         "left in the candidate's current SLA step. Call it for each candidate whose current or next step needs an interview."))
