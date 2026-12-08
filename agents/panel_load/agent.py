"""Panel Load agent (KAN-42): are interviewers the reason candidates miss, or are about to miss, the SLA of their step?

For each active requisition it finds the candidates who have missed or are at risk of missing the SLA of their current step, lets the model query
the interviewers through a tool (``find_available_interviewers``, which knows the days left in the SLA and finds the next best availability),
and alerts the engineering manager to panel availability problems with recommended actions."""
from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from common.base_agent import BaseAgent
from common.interviewers import FMT, interview_type_for, pacific_now, to_pacific
from common.schema import Insight
from common.tiers import ModelSpec
from sourcing.agent import SourcingAgent

from .capacity import summarize as panel_capacity
from .tools import PanelTools

log = logging.getLogger(__name__)
PROMPT = (Path(__file__).parent / "prompt.md").read_text().strip()  # the base prompt; versions are managed in Agent Configuration
MAX_AT_RISK = 15          # candidates sent to the model, most urgent first
MAX_ROUNDS = 4            # rounds of tool calls
MAX_TOOL_CALLS = 24       # tool calls in all
FALLBACK_CANDIDATES = 8   # if the model never calls the tool, the tool is run for this many of the most urgent candidates
NOTE_CHARS = 300
RISK_DAYS = 1.0           # at risk: this many days or fewer left, or a quarter of the step's SLA, whichever is more


class PanelLoadAgent(BaseAgent):
    name = "panel_load"
    description = "Interviewer and panel load, availability bottlenecks and their effect on SLA delays."
    system_prompt = PROMPT
    default_tier = "medium"
    implemented = True

    # -- who is at risk ------------------------------------------------------------------------------

    @staticmethod
    def at_risk(req: dict[str, Any], flow: list[dict], conn, now_pt: datetime) -> list[dict[str, Any]]:
        """Active candidates whose current step has missed its SLA ("missed") or has little time left ("at_risk"), most urgent first."""
        order = [f["step"] for f in flow]
        booked: dict[str, dict] = {}
        try:
            for r in conn.execute("SELECT i.candidate_id, i.stage, i.interviewer_id, i.starts_at, i.ends_at FROM interviews i ORDER BY i.id"):
                booked[(r["candidate_id"], r["stage"])] = {"interviewer": f"INT-{r['interviewer_id']:04d}", "start": r["starts_at"], "end": r["ends_at"]}
        except Exception:  # an older database without interviews
            pass
        out = []
        for c in req["candidates"]:
            if c["status"] != "Active":
                continue
            w = next((x for x in c["workflow"] if x["in_progress"] and x["baseline_sla_days"] is not None), None)
            if w is None or w["stage"] not in order or order.index(w["stage"]) == len(order) - 1:  # no SLA step, or the final step
                continue
            baseline, taken = w["baseline_sla_days"], w["current_sla_days"] or 0.0
            remaining = round(baseline - taken, 2)
            if remaining > max(RISK_DAYS, 0.25 * baseline):
                continue
            nxt = order[order.index(w["stage"]) + 1]
            deadline = to_pacific(w["entered_at"]) + timedelta(days=baseline)
            cid = int(c["candidate_id"].split("-")[1])
            entry = {"candidate_id": c["candidate_id"], "status": "missed" if remaining < 0 else "at_risk", "current_stage": w["stage"], "next_stage": nxt,
                     "step_entered_at": w["entered_at"], "baseline_sla_days": baseline, "days_in_step": round(taken, 2), "days_remaining": remaining, "sla_deadline": deadline.strftime(FMT),
                     "interview_needed_now": interview_type_for(req["role_family"], w["stage"]), "interview_needed_next": interview_type_for(req["role_family"], nxt),
                     "interview_booked_for_current_step": booked.get((cid, w["stage"])),
                     "latest_note": (w["notes"] or "")[:NOTE_CHARS] or None}
            out.append(entry)
        out.sort(key=lambda e: e["days_remaining"])
        return out

    # -- the model, with its tool ---------------------------------------------------------------------

    def _tool_loop(self, llm, config, body: dict[str, Any], tools: PanelTools) -> tuple[str | None, dict[str, int]]:
        """Lets the model call the tool for the at-risk candidates. Returns the tool results as text for the final answer, and the usage of the calls."""
        text = (f"Data (JSON):\n{json.dumps(body, default=str, separators=(',', ':'))}\n\nCall find_available_interviewers for the candidates whose "
                "current or next step needs an interview, then reply with the single word DONE.")
        _, usage = self.run_tools(llm, config, text, [tools.as_tool()], MAX_ROUNDS, MAX_TOOL_CALLS)
        if not tools.calls:
            # the model did not use the tool: run it ourselves for the most urgent candidates so the answer is still grounded in the interviewers
            log.warning("panel_load: the model did not call the tool; running it for the %d most urgent candidates", FALLBACK_CANDIDATES)
            for c in body["at_risk_candidates"][:FALLBACK_CANDIDATES]:
                step = "next" if c["interview_needed_next"] else "current"
                tools.as_tool().invoke({"candidate_id": c["candidate_id"], "step": step})
            header = "Tool results (the model did not call find_available_interviewers, so it was run for the most urgent candidates):"
        else:
            header = "Tool results from find_available_interviewers:"
        return header + "\n" + "\n".join(json.dumps({"call": a, "result": r}, separators=(",", ":")) for a, r in tools.calls), usage

    def run(self, payload: dict[str, Any], run_id: str, llm, spec: ModelSpec, config: dict | None = None, db_path=None) -> list[Insight]:
        """One insight per active requisition, each from a tool-using analysis followed by a structured answer."""
        now_pt = pacific_now(datetime.fromisoformat(payload["generated_at"].replace("Z", "+00:00")))
        state: dict[str, PanelTools] = {}

        def build(conn, req):
            risky = self.at_risk(req, payload["sla_flow"], conn, now_pt)[:MAX_AT_RISK]
            compact = SourcingAgent.compact(req, [])
            body = {"requisition": compact["requisition"] | {"job_description": None}, "stage_statistics": compact["active_stats"]["by_stage"],
                    "sla_flow": payload["sla_flow"], "at_risk_summary": {"missed": sum(c["status"] == "missed" for c in risky), "at_risk": sum(c["status"] == "at_risk" for c in risky)},
                    "at_risk_candidates": risky}
            if payload.get("interviewers", {}).get("interviewers"):
                body["panel_capacity"] = {t: panel_capacity(payload["interviewers"], t, datetime.fromisoformat(payload["generated_at"].replace("Z", "+00:00")))
                                          for t in ("Engineering", "Non-Engineering")}
            state[req["req_id"]] = PanelTools(conn, req["role_family"], risky, now_pt)
            return body, {"candidates_analyzed": len(req["candidates"]), "at_risk_candidates": len(risky)}

        def gather(conn, req, body):
            if not body["at_risk_candidates"]:
                return "There are no at-risk candidates, so no tool call is needed.", None
            text, usage = self._tool_loop(llm, config, body, state[req["req_id"]])
            return text, usage

        return self.per_requisition(payload, run_id, llm, spec, config, db_path, build, gather=gather)


AGENT = PanelLoadAgent()
