"""Pipeline Health agent (KAN-47): how likely is each active requisition to miss its target close date, and what should the engineering manager do?

For each active requisition it summarises how candidates are spread across the steps and how well the SLAs are met, lets the model call a tool
(``assess_fulfillment_risk``) that knows the days remaining and simulates the steps still ahead from the history of similar requisitions, and reads what
the other agents concluded in the same run. It returns a recommendation of 200 characters or fewer: the probability of missing the date and the top
three actions as bullets. The probability always comes from the tool, never from the model."""
from __future__ import annotations

import json
import logging
from datetime import datetime
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from common.base_agent import BaseAgent
from common.schema import Alternative, EvidenceItem, Insight
from common.tiers import ModelSpec
from sourcing.agent import SourcingAgent

from .history import stage_history, summarize
from .tools import HealthTools

log = logging.getLogger(__name__)
PROMPT = (Path(__file__).parent / "prompt.md").read_text().strip()  # the base prompt; versions are managed in Agent Configuration
MAX_RECOMMENDATION = 200      # characters, bullets included
ACTIONS = 3
ATTENTION = 12                # candidates past their step's SLA that are sent to the model, most overdue first
NOTE_CHARS = 250
OTHER_CHARS = 700             # what is kept of each other agent's recommendation
MAX_ROUNDS = 2
MAX_TOOL_CALLS = 2


class HealthOutput(BaseModel):
    """The Pipeline Health agent's answer: the three actions, and the shared insight fields."""
    model_config = ConfigDict(extra="forbid")
    actions: list[str] = Field(description="Exactly three short imperative actions, most impactful first, each at most 48 characters, no bullet character.")
    evidence: list[EvidenceItem] = Field(description="Stats, candidates or notes that back the actions.")
    confidence: float = Field(description="Confidence from 0 to 1.")
    alternative: Alternative = Field(description="A cheaper or different way to get the insight, with its trade-off.")
    extensions_json: str = Field(description="Agent-specific extra data as a JSON object encoded in a string; use \"{}\" if none.")


def headline(risk: dict[str, Any]) -> str:
    if risk["still_needed"] == 0:
        return "All roles are filled."
    if risk["overdue"]:
        return f"Target close date passed {abs(risk['days_remaining']):g} days ago."
    return f"{risk['probability_of_missing_pct']:g}% risk of missing target close."


def compose(risk: dict[str, Any], actions: list[str]) -> str:
    """The recommendation, at most 200 characters: the computed headline, then the top three actions as bullets (each cut to fit)."""
    head = headline(risk)
    actions = [a.strip().lstrip("-•* ").rstrip(".") for a in actions if a and a.strip()][:ACTIONS]
    if not actions:
        return head[:MAX_RECOMMENDATION]
    room = (MAX_RECOMMENDATION - len(head) - 3 * len(actions)) // len(actions)  # "\n• " before each action
    cut = lambda a: a if len(a) <= room else a[: max(1, room - 1)].rstrip() + "…"
    return head + "".join(f"\n• {cut(a)}" for a in actions)


class PipelineHealthAgent(BaseAgent):
    name = "pipeline_health"
    description = "Overall pipeline health: stage distribution, SLA adherence and the risk of missing target close dates."
    system_prompt = PROMPT
    default_tier = "medium"
    implemented = True
    uses_other_insights = True  # runs after the other agents so it can weigh what they found
    output_schema = HealthOutput

    def recommendation_text(self, out) -> str:
        return "\n".join(f"• {a}" for a in out.actions)  # provisional: run() rebuilds it with the computed headline

    def unpack(self, out) -> tuple[list, dict[str, Any]]:
        return [e.to_evidence() for e in out.evidence], {"actions": [a.strip() for a in out.actions][:ACTIONS]}

    # -- what the model is shown ------------------------------------------------------------------------

    @staticmethod
    def attention(req: dict[str, Any]) -> list[dict[str, Any]]:
        """Active candidates whose current step has run past its SLA, most overdue first, with their latest note."""
        out = []
        for c in req["candidates"]:
            if c["status"] != "Active":
                continue
            w = next((x for x in c["workflow"] if x["in_progress"]), None)
            if w and (w["sla_delay_days"] or 0) > 0:
                out.append({"candidate_id": c["candidate_id"], "stage": w["stage"], "step_entered_at": w["entered_at"], "days_in_step": w["current_sla_days"], "sla_days": w["baseline_sla_days"],
                            "days_over_sla": w["sla_delay_days"], "latest_note": (w["notes"] or "")[:NOTE_CHARS] or None})
        return sorted(out, key=lambda x: -x["days_over_sla"])[:ATTENTION]

    @staticmethod
    def others_for(payload: dict[str, Any], req_id: str) -> list[dict[str, Any]]:
        return [o for o in payload.get("other_insights", []) if o.get("req_id") in (req_id, None)]

    def run(self, payload: dict[str, Any], run_id: str, llm, spec: ModelSpec, config: dict | None = None, db_path=None) -> list[Insight]:
        """One insight per active requisition: the tool first, then the structured answer, then the recommendation is built from the computed probability."""
        now = datetime.fromisoformat(payload["generated_at"].replace("Z", "+00:00"))
        order = [f["step"] for f in payload["sla_flow"]]
        baseline = {f["step"]: f["baseline_sla_days"] for f in payload["sla_flow"]}
        state: dict[str, tuple[HealthTools, dict[str, Any]]] = {}

        def build(conn, req):
            history = stage_history(conn, req, order)
            compact = SourcingAgent.compact(req, [])
            tools = HealthTools(req, order, baseline, history, now)
            body = {"requisition": compact["requisition"] | {"job_description": None}, "stage_statistics": compact["active_stats"]["by_stage"], "sla_flow": payload["sla_flow"],
                    "history_by_step": summarize(history, order, baseline), "history_requisitions": history["requisitions"],
                    "candidates_by_stage": {s: sum(c["current_stage"] == s and c["status"] == "Active" for c in req["candidates"]) for s in order},
                    "candidates_needing_attention": self.attention(req), "other_agents": self.others_for(payload, req["req_id"])}
            extensions = {"candidates_analyzed": len(req["candidates"]), "history": {"requisitions": history["requisitions"], "same_title": history["same_title"], "related": history["related"]}}
            state[req["req_id"]] = (tools, extensions)
            return body, extensions

        def gather(conn, req, body):
            tools, extensions = state[req["req_id"]]
            text = (f"Data (JSON):\n{json.dumps(body, default=str, separators=(',', ':'))}\n\nCall assess_fulfillment_risk, then reply with the single word DONE.")
            _, usage = self.run_tools(llm, config, text, [tools.as_tool()], MAX_ROUNDS, MAX_TOOL_CALLS)
            fallback = not tools.calls
            if fallback:  # the model did not use the tool: run it here so the answer still rests on the computed risk
                log.warning("pipeline_health: the model did not call the tool; running it for %s", req["req_id"])
                tools.as_tool().invoke({})
            risk = tools.calls[-1][1]
            extensions["risk"] = risk
            header = "Tool result from assess_fulfillment_risk" + (" (the model did not call it, so it was run for it)" if fallback else "") + ". Use this probability and these figures exactly."
            return header + "\n" + json.dumps(risk, separators=(",", ":")), usage

        insights = self.per_requisition(payload, run_id, llm, spec, config, db_path, build, gather=gather)
        for i in insights:
            risk = i.extensions.get("risk")
            if risk:
                i.recommendation = compose(risk, i.extensions.get("actions", []))
                i.extensions["probability_of_missing_pct"] = risk["probability_of_missing_pct"]
                i.extensions["risk_level"] = risk["risk_level"]
        return insights


AGENT = PipelineHealthAgent()
