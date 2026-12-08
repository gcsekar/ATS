"""Rejection Reason agent (KAN-32): why candidates are rejected in each active requisition, where, and what to change."""
from __future__ import annotations

from collections import Counter
from pathlib import Path
from typing import Any

from common.base_agent import BaseAgent
from common.schema import Insight
from common.tiers import ModelSpec
from sourcing.agent import SourcingAgent

from common.reasons import RejectReasons

from common.similar import family_requisitions
from .history import analyze, similar_requisitions

PROMPT = (Path(__file__).parent / "prompt.md").read_text().strip()  # the base prompt; versions are managed in Agent Configuration


class RejectionPatternAgent(BaseAgent):
    name = "rejection_pattern"
    description = "Patterns in why candidates are rejected, by stage, role family and level, and what to change."
    system_prompt = PROMPT
    default_tier = "medium"
    implemented = True

    @staticmethod
    def rejection_summary(req: dict[str, Any], reasons: RejectReasons) -> dict[str, Any]:
        """The active requisition's own rejections: counts by stage and reason, and each one with its note."""
        rejected = [c for c in req["candidates"] if c["status"] == "Rejected"]
        details = []
        for c in rejected:
            rej = c["rejection"] or {}
            details.append({"candidate_id": c["candidate_id"], "profile_quality": c["data_quality"], "stage": rej.get("stage"),
                            "code": reasons.key(rej.get("reason_cd"), rej.get("reason_code")), "note": rej.get("reason_code"), "rejected_at": rej.get("rejected_at")})
        return {"candidates": len(req["candidates"]), "rejected": len(rejected), "rejected_pct": round(100 * len(rejected) / len(req["candidates"]), 1) if req["candidates"] else None,
                "by_stage": dict(Counter(d["stage"] for d in details)), "by_reason": dict(Counter(d["code"] for d in details)),
                "rejections": details}

    @staticmethod
    def similar_context(h: dict[str, Any], match: dict[str, int]) -> dict[str, Any]:
        """The narrower similar-role group, as context only: its size and rejection rate per stage, never the benchmark to compare with."""
        return {**match, "requisitions": h.get("requisitions"), "candidates": h.get("candidates"), "rejected_pct_of_candidates": h.get("rejected_pct_of_candidates"),
                "rejected_pct_by_stage": {s["stage"]: s["rejected_pct"] for s in h.get("stages_by_rejection_rate", [])}}

    def run(self, payload: dict[str, Any], run_id: str, llm, spec: ModelSpec, config: dict | None = None, db_path=None) -> list[Insight]:
        """One insight per active requisition, each from its own model call."""
        def build(conn, req):
            similar, match = similar_requisitions(conn, req)
            family = family_requisitions(conn, req)
            reasons = RejectReasons.load(conn)
            body = SourcingAgent.compact(req, payload["sourcing_channels"]) | {
                "active_rejections": self.rejection_summary(req, reasons), "history_benchmark": analyze(conn, family, req),
                "benchmark_scope": {"basis": f"all historical {req['role_family']} requisitions (the same baseline for every {req['role_family']} requisition)", "requisitions": len(family)},
                "similar_role_context": self.similar_context(analyze(conn, similar, req), match),
                "sla_flow": payload["sla_flow"]}
            body["active_stats"].pop("channel_fit", None)  # channel quality is the Sourcing agent's subject, not this agent's
            body["reason_code_glossary"] = reasons.glossary_for(body)  # what each code in this data means, for just the codes present
            return body, {"history": {"requisitions": len(similar), **match}, "candidates_analyzed": len(req["candidates"])}
        return self.per_requisition(payload, run_id, llm, spec, config, db_path, build)


AGENT = RejectionPatternAgent()
