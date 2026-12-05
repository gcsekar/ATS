"""Rejection Reason agent (KAN-32): why candidates are rejected in each active requisition, where, and what to change."""
from __future__ import annotations

from collections import Counter
from pathlib import Path
from typing import Any

from common.base_agent import BaseAgent
from common.schema import Insight
from common.tiers import ModelSpec
from sourcing.agent import SourcingAgent

from .history import analyze, categorize, similar_requisitions

PROMPT = (Path(__file__).parent / "prompt.md").read_text().strip()  # the base prompt; versions are managed in Agent Configuration


class RejectionPatternAgent(BaseAgent):
    name = "rejection_pattern"
    description = "Patterns in why candidates are rejected, by stage, role family and level, and what to change."
    system_prompt = PROMPT
    default_tier = "medium"
    implemented = True

    @staticmethod
    def rejection_summary(req: dict[str, Any]) -> dict[str, Any]:
        """The active requisition's own rejections: counts by stage, reason and channel, and each one with its note."""
        rejected = [c for c in req["candidates"] if c["status"] == "Rejected"]
        details = []
        for c in rejected:
            rej = c["rejection"] or {}
            details.append({"candidate_id": c["candidate_id"], "source_channel": c["source_channel"], "profile_quality": c["data_quality"], "stage": rej.get("stage"),
                            "reason_category": categorize(rej.get("reason_code")), "note": rej.get("reason_code"), "rejected_at": rej.get("rejected_at")})
        sent = Counter(c["source_channel"] for c in req["candidates"])
        out = Counter(c["source_channel"] for c in rejected)
        return {"candidates": len(req["candidates"]), "rejected": len(rejected), "rejected_pct": round(100 * len(rejected) / len(req["candidates"]), 1) if req["candidates"] else None,
                "by_stage": dict(Counter(d["stage"] for d in details)), "by_reason": dict(Counter(d["reason_category"] for d in details)),
                "by_channel": {ch: {"candidates": n, "rejected": out[ch]} for ch, n in sent.items()}, "rejections": details}

    def run(self, payload: dict[str, Any], run_id: str, llm, spec: ModelSpec, config: dict | None = None, db_path=None) -> list[Insight]:
        """One insight per active requisition, each from its own model call."""
        def build(conn, req):
            similar, match = similar_requisitions(conn, req)
            body = SourcingAgent.compact(req, payload["sourcing_channels"]) | {
                "active_rejections": self.rejection_summary(req), "history_benchmark": analyze(conn, similar, req),
                "sourcing_channels": payload["sourcing_channels"], "sla_flow": payload["sla_flow"]}
            return body, {"history": {"requisitions": len(similar), **match}, "candidates_analyzed": len(req["candidates"])}
        return self.per_requisition(payload, run_id, llm, spec, config, db_path, build)


AGENT = RejectionPatternAgent()
