"""Sourcing agent (KAN-26): finds what is slowing candidates down in each active requisition's pipeline."""
from __future__ import annotations

import json
import logging
from collections import Counter
from pathlib import Path
from typing import Any

from common.base_agent import BaseAgent
from common.reasons import RejectReasons
from pydantic import BaseModel, ConfigDict, Field

from common.schema import Alternative, EvidenceItem, Insight
from common.tiers import ModelSpec

from .history import analyze, similar_requisitions
from .tools import ChannelTools

log = logging.getLogger(__name__)
MAX_JD_CHARS = 1500
MAX_PROFILE_CHARS = 240
MAX_TOOL_ROUNDS = 3
MAX_TOOL_CALLS = 6

PROMPT = (Path(__file__).parent / "prompt.md").read_text().strip()  # the base prompt; versions are managed in Agent Configuration


class CandidateRecommendation(BaseModel):
    """One section of the answer: what to do about one candidate, and the evidence for it."""
    model_config = ConfigDict(extra="forbid")
    id: str = Field(description="The candidate id, for example CAND-0064.")
    candidate_recommendation: str = Field(description="The actions for this candidate.")
    evidence: list[EvidenceItem] = Field(description="Evidence for this candidate's recommendation, with every field (null when unused).")


class SourcingRecommendation(BaseModel):
    """The recommendation, in two parts: the overall actions, and a section for each candidate."""
    model_config = ConfigDict(extra="forbid")
    summary: str = Field(description="One short paragraph of concrete actions for the whole requisition, most impactful first.")
    recommendations: list[CandidateRecommendation] = Field(description="One section for each candidate that needs action.")


class SourcingOutput(BaseModel):
    """The Sourcing agent's answer: the shared insight fields, with the candidate sections inside ``recommendation``."""
    model_config = ConfigDict(extra="forbid")
    recommendation: SourcingRecommendation
    evidence: list[EvidenceItem] = Field(description="Evidence for the overall recommendation; an empty list if the candidate sections cover it.")
    confidence: float = Field(description="Confidence from 0 to 1.")
    alternative: Alternative = Field(description="A cheaper or different way to get the insight, with its trade-off.")
    extensions_json: str = Field(description="Agent-specific extra data as a JSON object encoded in a string; use \"{}\" if none.")


class SourcingAgent(BaseAgent):
    name = "sourcing"
    description = "Which sourcing channels deliver strong candidates for which roles and levels, and where to source next."
    system_prompt = PROMPT
    default_tier = "medium"
    implemented = True
    output_schema = SourcingOutput

    @staticmethod
    def _sections(out) -> list:
        rec = out.recommendation
        return list(getattr(rec, "recommendations", None) or [])

    def recommendation_text(self, out) -> str:
        """The overall paragraph, then each candidate's section, so everything is in the one recommendation that is shown and judged."""
        rec = out.recommendation
        if isinstance(rec, str):  # a model or test that answered with plain text
            return rec
        lines = [f"- {sec.id}: {sec.candidate_recommendation}" for sec in self._sections(out)]
        return rec.summary + ("\n\nBy candidate:\n" + "\n".join(lines) if lines else "")

    def unpack(self, out) -> tuple[list, dict[str, Any]]:
        """The insight's evidence is the overall evidence plus every candidate's; the candidate sections are also kept, structured, under extensions."""
        sections = self._sections(out)
        evidence = [e.to_evidence() for e in out.evidence] + [e.to_evidence() for sec in sections for e in sec.evidence]
        more = {"candidate_recommendations": [{"id": sec.id, "candidate_recommendation": sec.candidate_recommendation,
                                               "evidence": [e.to_evidence().model_dump() for e in sec.evidence]} for sec in sections]} if sections else {}
        return evidence, more

    # -- active requisition, trimmed for the model ------------------------------------------------

    @staticmethod
    def compact(req: dict[str, Any], channels: list[dict]) -> dict[str, Any]:
        cands, per_stage = [], {}
        overdue = []
        for c in req["candidates"]:
            wf = []
            for w in c["workflow"]:
                wf.append({"stage": w["stage"], "entered_at": w["entered_at"], "outcome": w["outcome"] or ("in progress" if w["in_progress"] else None), "baseline_sla_days": w["baseline_sla_days"],
                           "current_sla_days": w["current_sla_days"], "sla_delay_days": w["sla_delay_days"], "notes": w["notes"]})
                if w["baseline_sla_days"] is not None:
                    s = per_stage.setdefault(w["stage"], {"seen": 0, "delayed": 0, "delay_days": 0.0, "rejected": 0})
                    s["seen"] += 1
                    if (w["sla_delay_days"] or 0) > 0:
                        s["delayed"] += 1
                        s["delay_days"] += w["sla_delay_days"]
                        if w["in_progress"]:
                            overdue.append({"candidate_id": c["candidate_id"], "stage": w["stage"], "delay_days": w["sla_delay_days"]})
                    s["rejected"] += w["outcome"] == "Rejected"
            cands.append({"candidate_id": c["candidate_id"], "source_channel": c["source_channel"], "profile_quality": c["data_quality"], "status": c["status"],
                          "current_stage": c["current_stage"], "profile": (c["skill_desc"] or "")[:MAX_PROFILE_CHARS], "workflow": wf, "rejection": c["rejection"]})
        fam = {ch["name"]: ch for ch in channels}
        fit = Counter()
        for c in req["candidates"]:
            ch = fam.get(c["source_channel"])
            ok = bool(ch and ch["role_family"] in ("Both", req["role_family"]) and (not ch["levels"] or req["level"] in ch["levels"]))
            fit["suitable" if ok else "unsuitable"] += 1
        return {
            "requisition": {k: req[k] for k in ("req_id", "title", "role_family", "level", "status", "opened_at", "target_close_days", "num_roles", "jd_quality")}
            | {"job_description": (req["job_description"] or "")[:MAX_JD_CHARS]},
            "active_stats": {"candidates": len(req["candidates"]), "active": sum(c["status"] == "Active" for c in req["candidates"]),
                             "rejected": sum(c["status"] == "Rejected" for c in req["candidates"]), "channel_fit": dict(fit),
                             "by_profile_quality": dict(Counter(c["data_quality"] or "Unknown" for c in req["candidates"])),
                             "by_stage": {k: {**v, "delay_days": round(v["delay_days"], 2)} for k, v in per_stage.items()}, "in_progress_past_sla": overdue},
            "candidates": cands,
        }

    def run(self, payload: dict[str, Any], run_id: str, llm, spec: ModelSpec, config: dict | None = None, db_path=None) -> list[Insight]:
        """One insight per active requisition, each from its own model calls: the channel tools first, then the structured answer."""
        tools_of: dict[str, ChannelTools] = {}

        def build(conn, req):
            similar, match = similar_requisitions(conn, req)
            body = self.compact(req, payload["sourcing_channels"]) | {"history_benchmark": analyze(conn, similar, req), "sourcing_channels": payload["sourcing_channels"],
                                                                      "sla_flow": payload["sla_flow"]}
            body["reason_code_glossary"] = RejectReasons.load(conn).glossary_for(body)  # what each reject reason code in this data means, for just the codes present
            tools_of[req["req_id"]] = ChannelTools(conn, req)
            return body, {"history": {"requisitions": len(similar), **match}, "candidates_analyzed": len(req["candidates"])}

        def gather(conn, req, body):
            """KAN-43: the success rates and the ranking of channels come from tools that query the historical data, not from the model."""
            tools = tools_of[req["req_id"]]
            used = dict(Counter(c["source_channel"] for c in req["candidates"]))
            text = (f"Requisition {req['req_id']}: {req['role_family']}, {req['level']}. Its candidates came from these channels: {json.dumps(used)}.\n\n"
                    f"Call rank_channels_for_requisition and compute_channel_success_rates (for role type {req['role_family']}), then reply with the single word DONE.")
            _, usage = self.run_tools(llm, config, text, tools.as_tools(), MAX_TOOL_ROUNDS, MAX_TOOL_CALLS)
            fallback = not tools.calls
            if fallback:  # the model did not use the tools: run them here so the answer still rests on computed figures
                log.warning("sourcing: the model did not call the channel tools; running them for %s", req["req_id"])
                for tool in tools.as_tools():
                    tool.invoke({"role_family": req["role_family"]} if tool.name == "compute_channel_success_rates" else {})
            header = ("Channel metrics from the historical data" + (" (the model did not call the tools, so they were run for it)" if fallback else "") +
                      ". They were computed by tools that query the historical data. Use these figures and this ranking for every claim about which channels succeed, "
                      "and do not compute success rates or rankings yourself. Success means progressing through to the offer stage.")
            return header + "\n" + "\n".join(json.dumps({"tool": n, "args": a, "result": r}, separators=(",", ":")) for n, a, r in tools.calls), usage

        return self.per_requisition(payload, run_id, llm, spec, config, db_path, build, gather=gather)


AGENT = SourcingAgent()
