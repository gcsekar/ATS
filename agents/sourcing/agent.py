"""Sourcing agent (KAN-26): finds what is slowing candidates down in each active requisition's pipeline."""
from __future__ import annotations

import json
import logging
from collections import Counter
from pathlib import Path
from typing import Any

from langchain_core.messages import HumanMessage, SystemMessage

from common import db
from common.base_agent import BaseAgent, PartialFailure
from common.schema import Insight
from common.tiers import ModelSpec

from .history import analyze, similar_requisitions

log = logging.getLogger(__name__)
MAX_JD_CHARS = 1500
MAX_PROFILE_CHARS = 240

PROMPT = (Path(__file__).parent / "prompt.md").read_text().strip()  # the base prompt; versions are managed in Agent Configuration


class SourcingAgent(BaseAgent):
    name = "sourcing"
    description = "Which sourcing channels deliver strong candidates for which roles and levels, and where to source next."
    system_prompt = PROMPT
    default_tier = "medium"
    implemented = True

    # -- active requisition, trimmed for the model ------------------------------------------------

    @staticmethod
    def compact(req: dict[str, Any], channels: list[dict]) -> dict[str, Any]:
        cands, per_stage = [], {}
        overdue = []
        for c in req["candidates"]:
            wf = []
            for w in c["workflow"]:
                wf.append({"stage": w["stage"], "outcome": w["outcome"] or ("in progress" if w["in_progress"] else None), "baseline_sla_days": w["baseline_sla_days"],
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
        """One insight per active requisition, each from its own model call."""
        if db_path is None:
            raise ValueError("the sourcing agent needs db_path to read historical requisitions")
        insights, errors = [], []
        conn = db.connect_ro(db_path)
        try:
            for req in payload["requisitions"]:
                try:
                    similar, match = similar_requisitions(conn, req)
                    history = analyze(conn, similar, req)
                    body = self.compact(req, payload["sourcing_channels"]) | {"history_benchmark": history, "sourcing_channels": payload["sourcing_channels"],
                                                                              "sla_flow": payload["sla_flow"]}
                    messages = [SystemMessage(content=f"{self.system_prompt}\n\nReply with one insight following the required schema."),
                                HumanMessage(content=f"Data (JSON):\n{json.dumps(body, default=str, separators=(',', ':'))}")]
                    insights.append(self.insight_from(messages, run_id, llm, spec, config, extensions={
                        "req_id": req["req_id"], "history": {"requisitions": len(similar), **match}, "candidates_analyzed": len(req["candidates"])}))
                except Exception as e:  # one requisition failing must not stop the others
                    log.warning("sourcing: %s failed: %s", req["req_id"], e)
                    errors.append(f"{req['req_id']}: {type(e).__name__}: {e}")
        finally:
            conn.close()
        if errors and not insights:
            raise RuntimeError("; ".join(errors))
        if errors:
            raise PartialFailure(insights, errors)
        return insights


AGENT = SourcingAgent()
