"""Base class for every downstream agent (KAN-25).

A sub-agent only declares its name, description and prompt. The framework supplies the master payload,
the model for the selected tier, the shared output contract, the run_id and the cost of the insight.
"""
from __future__ import annotations

import json
import time
from typing import Any

from langchain_core.messages import HumanMessage, SystemMessage

from pydantic import BaseModel, ConfigDict, Field

from .schema import CostOfInsight, Insight, ModelOutput, validate_insight
from .tiers import ModelSpec, usd_estimate

MAX_PAYLOAD_CHARS = 400_000  # guard against sending a huge payload by accident


class PartialFailure(Exception):
    """Raised by an agent that produced some insights but failed on part of its work; the orchestrator keeps the
    insights and records the errors."""

    def __init__(self, insights: list, errors: list[str]):
        super().__init__("; ".join(errors))
        self.insights, self.errors = insights, errors


class Verdict(BaseModel):
    model_config = ConfigDict(extra="forbid")
    supported: bool = Field(description="True if the recommendation follows from the data and the evidence is accurate.")
    issues: list[str] = Field(description="Specific problems found; an empty list if none.")


def _usage(raw) -> tuple[int, int, int]:
    u = getattr(raw, "usage_metadata", None) or {}
    cached = (u.get("input_token_details") or {}).get("cache_read", 0)
    return int(u.get("input_tokens", 0)), int(u.get("output_tokens", 0)), int(cached or 0)


class BaseAgent:
    name: str = ""                 # unique, snake_case; also the agent's folder name
    description: str = ""
    system_prompt: str = ""
    default_tier: str = "small"
    implemented: bool = False      # the orchestrator skips agents that are not implemented yet

    def prepare_input(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Override to send an agent only the part of the master payload it needs."""
        return payload

    def build_messages(self, payload: dict[str, Any]) -> list:
        text = json.dumps(self.prepare_input(payload), default=str, separators=(",", ":"))
        if len(text) > MAX_PAYLOAD_CHARS:
            raise ValueError(f"{self.name}: payload is {len(text)} characters (limit {MAX_PAYLOAD_CHARS}); override prepare_input to trim it")
        return [
            SystemMessage(content=f"{self.system_prompt}\n\nReply with one insight following the required schema. Cite evidence from the data."),
            HumanMessage(content=f"Run data (JSON):\n{text}"),
        ]

    def run(self, payload: dict[str, Any], run_id: str, llm, spec: ModelSpec, config: dict | None = None, db_path=None) -> list[Insight]:
        """One model call over the whole payload, returning one validated insight. Override for agents that
        produce several insights or need more data (``db_path`` is the SQLite database the orchestrator read)."""
        return [self.insight_from(self.build_messages(payload), run_id, llm, spec, config)]

    def insight_from(self, messages: list, run_id: str, llm, spec: ModelSpec, config: dict | None = None,
                     extensions: dict[str, Any] | None = None) -> Insight:
        """Calls the model once and wraps its answer in the shared contract (agent, run_id, cost_of_insight)."""
        structured = llm.with_structured_output(ModelOutput, include_raw=True)
        started = time.perf_counter()
        res = structured.invoke(messages, config=config)
        latency_ms = int((time.perf_counter() - started) * 1000)
        out = res["parsed"]
        if out is None:
            raise ValueError(f"{self.name}: the model did not return a valid insight ({res.get('parsing_error')})")
        tokens_in, tokens_out, cached = _usage(res["raw"])
        try:
            own = json.loads(out.extensions_json or "{}")
            if not isinstance(own, dict):
                raise ValueError("not an object")
        except ValueError:
            own = {"unparsed_extensions": out.extensions_json}
        return validate_insight(Insight(
            agent=self.name, run_id=run_id, recommendation=out.recommendation, evidence=[e.to_evidence() for e in out.evidence],
            confidence=min(1.0, max(0.0, out.confidence)),
            cost_of_insight=CostOfInsight(model=spec.model_id, input_tokens=tokens_in, output_tokens=tokens_out,
                                          usd_estimate=usd_estimate(spec, tokens_in, tokens_out, cached), latency_ms=latency_ms),
            alternative=out.alternative, extensions={**own, **(extensions or {})},
        ))

    def validate(self, insight: Insight, payload: dict[str, Any], llm, spec: ModelSpec, config: dict | None = None) -> dict[str, Any]:
        """Second opinion from the configured validation model: is the insight supported by the data?
        The result is stored under ``extensions.validation``; a failing validator never drops the insight."""
        started = time.perf_counter()
        res = llm.with_structured_output(Verdict, include_raw=True).invoke([
            SystemMessage(content="You check an analyst's recommendation against the data. Say whether it is supported and list any problems."),
            HumanMessage(content=f"Data (JSON):\n{json.dumps(self.prepare_input(payload), default=str, separators=(',', ':'))}\n\nInsight:\n{insight.model_dump_json()}"),
        ], config=config)
        verdict = res["parsed"]
        if verdict is None:
            raise ValueError(f"the validation model did not return a verdict ({res.get('parsing_error')})")
        tokens_in, tokens_out, cached = _usage(res["raw"])
        return {"model": spec.model_id, "supported": verdict.supported, "issues": verdict.issues, "input_tokens": tokens_in, "output_tokens": tokens_out,
                "usd_estimate": usd_estimate(spec, tokens_in, tokens_out, cached), "latency_ms": int((time.perf_counter() - started) * 1000)}
