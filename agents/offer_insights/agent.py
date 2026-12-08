"""Offer Insights agent (KAN-34): how offers are accepted or declined for each active requisition, why, and what to change."""
from __future__ import annotations

import re
from collections import Counter
from pathlib import Path
from typing import Any

from common.base_agent import BaseAgent
from common.schema import Insight
from common.stats import rate
from common.tiers import ModelSpec
from sourcing.agent import SourcingAgent

from common.reasons import RejectReasons

from common.similar import family_requisitions
from .history import ACCEPTED, DECLINED, EXTENDED, analyze, similar_requisitions

PROMPT = (Path(__file__).parent / "prompt.md").read_text().strip()  # the base prompt; versions are managed in Agent Configuration
OFFER_STAGE = re.compile(r"offer", re.I)


class OfferInsightsAgent(BaseAgent):
    name = "offer_insights"
    description = "Offer extension, acceptance and decline patterns, and how to improve offer conversion."
    system_prompt = PROMPT
    default_tier = "medium"
    implemented = True

    @staticmethod
    def offer_summary(req: dict[str, Any], reasons: RejectReasons) -> dict[str, Any]:
        """The active requisition's own offers: accepted, declined (with category and note) and still pending (with how long they have waited)."""
        accepted, declined, pending = [], [], []
        for c in req["candidates"]:
            wf = c["workflow"]
            ext = next((w for w in wf if EXTENDED.search(w["stage"])), None)
            if ext is None:
                continue
            row = {"candidate_id": c["candidate_id"], "source_channel": c["source_channel"], "profile_quality": c["data_quality"],
                   "days_in_offer_stage": ext["current_sla_days"], "offer_sla_days": ext["baseline_sla_days"], "offer_sla_delay_days": ext["sla_delay_days"]}
            rej = c["rejection"] if c["rejection"] and OFFER_STAGE.search(c["rejection"]["stage"] or "") else None
            if any(ACCEPTED.search(w["stage"]) for w in wf):
                accepted.append(row)
            elif rej or any(DECLINED.search(w["stage"]) for w in wf):
                note = rej["reason_code"] if rej else next((w["notes"] for w in wf if DECLINED.search(w["stage"])), None)
                declined.append({**row, "code": reasons.key(rej.get("reason_cd") if rej else None, note), "note": note})
            else:
                pending.append(row)
        decided = len(accepted) + len(declined)
        sent = Counter(r["source_channel"] for r in accepted + declined + pending)
        won = Counter(r["source_channel"] for r in accepted)
        return {"offers_extended": decided + len(pending), "accepted": len(accepted), "declined": len(declined), "pending": len(pending),
                "acceptance_pct_of_decided": rate(len(accepted), decided), "decline_reasons": dict(Counter(d["code"] for d in declined)),
                "by_channel": {ch: {"offers": n, "accepted": won[ch]} for ch, n in sent.items()},
                "pending_offers": pending, "declined_offers": declined, "accepted_offers": accepted}

    @staticmethod
    def similar_context(h: dict[str, Any], match: dict[str, int]) -> dict[str, Any]:
        """The narrower similar-role group, as context only: its size and acceptance, never the benchmark to compare with."""
        return {**match, "requisitions": h.get("requisitions"), "decided_offers": h.get("decided_offers"), "acceptance_pct_of_decided_offers": h.get("acceptance_pct_of_decided_offers")}

    def run(self, payload: dict[str, Any], run_id: str, llm, spec: ModelSpec, config: dict | None = None, db_path=None) -> list[Insight]:
        """One insight per active requisition, each from its own model call."""
        def build(conn, req):
            similar, match = similar_requisitions(conn, req)
            family = family_requisitions(conn, req)
            reasons = RejectReasons.load(conn)
            body = SourcingAgent.compact(req, payload["sourcing_channels"]) | {
                "this_requisition_offers": self.offer_summary(req, reasons), "history_benchmark": analyze(conn, family, req),
                "benchmark_scope": {"basis": f"all historical {req['role_family']} requisitions (the same baseline for every {req['role_family']} requisition)", "requisitions": len(family),
                                    "decided_offers": None},
                "similar_role_context": self.similar_context(analyze(conn, similar, req), match),
                "sourcing_channels": payload["sourcing_channels"], "sla_flow": payload["sla_flow"]}
            body["benchmark_scope"]["decided_offers"] = body["history_benchmark"].get("decided_offers")
            body["reason_code_glossary"] = reasons.glossary_for(body)  # what each code in this data means, for just the codes present
            return body, {"history": {"requisitions": len(similar), **match}, "candidates_analyzed": len(req["candidates"])}
        return self.per_requisition(payload, run_id, llm, spec, config, db_path, build)


AGENT = OfferInsightsAgent()
