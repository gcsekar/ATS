"""Run-level judgment (KAN-35): the orchestrator consolidates every agent's insights for a run and judges whether each one is
actionable, grounded and free of unsupported claims, using the model chosen for "orchestrator" in Agent Configuration."""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from langchain_core.messages import HumanMessage, SystemMessage
from pydantic import BaseModel, ConfigDict, Field

from common.base_agent import MAX_PAYLOAD_CHARS, _usage
from common.stats import rate
from common.tiers import ModelSpec, usd_estimate

PROMPT = (Path(__file__).parent / "prompt.md").read_text().strip()  # the base prompt; versions are managed in Agent Configuration
MAX_EVIDENCE = 8
MAX_TEXT = 600


class InsightJudgment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    insight_id: int = Field(description="The id of the insight being judged, exactly as given.")
    actionable: bool = Field(description="True if it tells the team something concrete to do.")
    actionable_reason: str = Field(description="One sentence.")
    grounded: bool = Field(description="True if every figure and name it uses is supported by its evidence and the requisition facts.")
    grounded_reason: str = Field(description="One sentence.")
    unsupported_claims: list[str] = Field(description="Each claim the data does not support, briefly; an empty list if none.")


class AgentJudgment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent: str
    summary: str = Field(description="One sentence on how reliable this agent was in this run.")
    concerns: list[str] = Field(description="Main concerns; an empty list if none.")


class RunJudgment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    overall_trust: str = Field(description='"High", "Medium" or "Review needed".')
    overall_summary: str = Field(description="One or two sentences saying why.")
    insights: list[InsightJudgment]
    agents: list[AgentJudgment]
    cross_agent_issues: list[str] = Field(description="Contradictions, duplicated advice or gaps between agents; an empty list if none.")
    top_actions: list[str] = Field(description="The three most important actions across all requisitions, most impactful first.")


def _trim(text, n=MAX_TEXT):
    return text if not isinstance(text, str) or len(text) <= n else text[:n] + "…"


MAX_FINDINGS = 6000   # characters of structured findings per insight


def _shorten(v, n):
    """Every string inside the findings cut to n characters, so a long list keeps all its entries instead of losing the last ones."""
    if isinstance(v, str):
        return _trim(v, n)
    if isinstance(v, list):
        return [_shorten(x, n) for x in v]
    if isinstance(v, dict):
        return {k: _shorten(x, n) for k, x in v.items()}
    return v


def fit_findings(ext: dict[str, Any], limit: int = MAX_FINDINGS) -> tuple[Any, bool]:
    """The findings the judge sees: whole when they fit, otherwise with each text shortened (never the end cut off). Returns (findings, shortened)."""
    if len(json.dumps(ext, default=str)) <= limit:
        return ext, False
    for n in (400, 250, 150, 90):
        short = _shorten(ext, n)
        if len(json.dumps(short, default=str)) <= limit:
            return short, True
    return {"truncated": _trim(json.dumps(ext, default=str), limit)}, True


def digest(insights: list[dict], payload: dict[str, Any]) -> dict[str, Any]:
    """What the judge sees: each insight with its evidence, findings and the agent's own check, plus the key facts per requisition."""
    from sourcing.agent import SourcingAgent  # the same compact facts the agents were given
    facts = {}
    for req in payload.get("requisitions", []):
        c = SourcingAgent.compact(req, payload.get("sourcing_channels", []))
        facts[req["req_id"]] = {"requisition": c["requisition"] | {"job_description": _trim(c["requisition"].get("job_description"), 300)}, "active_stats": c["active_stats"]}
    out = []
    for i in insights:
        ext = {k: v for k, v in i["extensions"].items() if k not in ("validation", "prompt_version", "history", "candidates_analyzed", "candidate_recommendations")}
        v = i["extensions"].get("validation")
        out.append({"insight_id": i["id"], "agent": i["agent"], "req_id": i["extensions"].get("req_id"), "recommendation": _trim(i["recommendation"], 4000),
                    "confidence": i["confidence"], "evidence": [{k: _trim(x) for k, x in e.items()} for e in i["evidence"][:MAX_EVIDENCE]],
                    "alternative": i["alternative"], "findings": fit_findings(ext)[0], "findings_shortened": fit_findings(ext)[1],
                    "agent_check": ({"supported": v.get("supported"), "issues": [_trim(x, 300) for x in v.get("issues", [])], "error": v.get("error")} if v else None)})
    return {"requisition_facts": facts, "insights": out}


def rates(judgments: list[dict], insights: list[dict]) -> dict[str, Any]:
    """Shares of judged insights that are actionable, grounded and free of unsupported claims, overall and per agent (computed here, not by the model)."""
    agent_of = {i["id"]: i["agent"] for i in insights}

    def block(js):
        n = len(js)
        return {"judged": n, "actionable_pct": rate(sum(j["actionable"] for j in js), n), "grounded_pct": rate(sum(j["grounded"] for j in js), n),
                "claims_free_pct": rate(sum(not j["unsupported_claims"] for j in js), n), "unsupported_claims": sum(len(j["unsupported_claims"]) for j in js),
                "fully_sound_pct": rate(sum(j["actionable"] and j["grounded"] and not j["unsupported_claims"] for j in js), n)}
    by_agent = {a: block([j for j in judgments if agent_of.get(j["insight_id"]) == a]) for a in sorted(set(agent_of.values()))}
    return {"overall": block(judgments), "by_agent": by_agent}


def judge_run(insights: list[dict], payload: dict[str, Any], llm, spec: ModelSpec, system_prompt: str = PROMPT, config: dict | None = None) -> dict[str, Any]:
    """One model call over every insight of the run. Returns the analysis to store (judgments, rates, cost)."""
    data = json.dumps(digest(insights, payload), default=str, separators=(",", ":"))
    if len(data) > MAX_PAYLOAD_CHARS:
        raise ValueError(f"the run is too large to judge in one call ({len(data)} characters, limit {MAX_PAYLOAD_CHARS})")
    started = time.perf_counter()
    res = llm.with_structured_output(RunJudgment, method="json_schema", include_raw=True).invoke(
        [SystemMessage(content=system_prompt), HumanMessage(content=f"Run data (JSON):\n{data}")], config=config)
    out = res["parsed"]
    if out is None:
        raise ValueError(f"the judge model did not return a valid judgment ({res.get('parsing_error')})")
    tokens_in, tokens_out, cached = _usage(res["raw"])
    known = {i["id"] for i in insights}
    judgments = [j.model_dump() for j in out.insights if j.insight_id in known]
    seen = {j["insight_id"] for j in judgments}
    return {
        "model": spec.model_id, "overall_trust": out.overall_trust if out.overall_trust in ("High", "Medium", "Review needed") else "Review needed",
        "overall_summary": out.overall_summary, "insights": judgments, "unjudged_insight_ids": sorted(known - seen),
        "agents": [a.model_dump() for a in out.agents], "cross_agent_issues": out.cross_agent_issues, "top_actions": out.top_actions,
        "rates": rates(judgments, insights),
        "cost": {"input_tokens": tokens_in, "output_tokens": tokens_out, "usd_estimate": usd_estimate(spec, tokens_in, tokens_out, cached), "latency_ms": int((time.perf_counter() - started) * 1000)},
    }
