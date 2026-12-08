"""Base class for every downstream agent (KAN-25).

A sub-agent only declares its name, description and prompt. The framework supplies the master payload,
the model for the selected tier, the shared output contract, the run_id and the cost of the insight.
"""
from __future__ import annotations

import json
import logging
import time
from typing import Any

from langchain_core.messages import HumanMessage, SystemMessage

from pydantic import BaseModel, ConfigDict, Field

from .schema import CostOfInsight, Insight, ModelOutput, validate_insight
from .tiers import ModelSpec, usd_estimate

log = logging.getLogger(__name__)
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
    output_schema: type = ModelOutput  # what the model is made to return (enforced by structured output); an agent may extend it, see unpack()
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

    def per_requisition(self, payload: dict[str, Any], run_id: str, llm, spec: ModelSpec, config: dict | None, db_path, build) -> list[Insight]:
        """One insight per active requisition, each from its own model call. ``build(conn, req)`` returns the data
        sent to the model and the extensions to store. One requisition failing does not stop the others."""
        from . import db  # local import: db does not depend on agents
        if db_path is None:
            raise ValueError(f"the {self.name} agent needs db_path to read historical requisitions")
        insights, errors = [], []
        conn = db.connect_ro(db_path)
        try:
            for req in payload["requisitions"]:
                try:
                    body, extensions = build(conn, req)
                    messages = [SystemMessage(content=f"{self.system_prompt}\n\nReply in the required output format."),
                                HumanMessage(content=f"Data (JSON):\n{json.dumps(body, default=str, separators=(',', ':'))}")]
                    insights.append(self.insight_from(messages, run_id, llm, spec, config, extensions={"req_id": req["req_id"], **extensions}))
                except Exception as e:
                    log.warning("%s: %s failed: %s", self.name, req["req_id"], e)
                    errors.append(f"{req['req_id']}: {type(e).__name__}: {e}")
        finally:
            conn.close()
        if errors and not insights:
            raise RuntimeError("; ".join(errors))
        if errors:
            raise PartialFailure(insights, errors)
        return insights

    def recommendation_text(self, out) -> str:
        """The insight's recommendation text; override when the model's recommendation is structured."""
        return out.recommendation

    def unpack(self, out) -> tuple[list, dict[str, Any]]:
        """(evidence, extra extensions) from the model's answer. Override together with ``output_schema`` for an agent whose answer has more
        than the shared fields; the extra part is stored under ``extensions``."""
        return [e.to_evidence() for e in out.evidence], {}

    def insight_from(self, messages: list, run_id: str, llm, spec: ModelSpec, config: dict | None = None,
                     extensions: dict[str, Any] | None = None) -> Insight:
        """Calls the model once and wraps its answer in the shared contract (agent, run_id, cost_of_insight)."""
        structured = llm.with_structured_output(self.output_schema, method="json_schema", include_raw=True)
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
        evidence, more = self.unpack(out)
        return validate_insight(Insight(
            agent=self.name, run_id=run_id, recommendation=self.recommendation_text(out), evidence=evidence,
            confidence=min(1.0, max(0.0, out.confidence)),
            cost_of_insight=CostOfInsight(model=spec.model_id, input_tokens=tokens_in, output_tokens=tokens_out,
                                          usd_estimate=usd_estimate(spec, tokens_in, tokens_out, cached), latency_ms=latency_ms),
            alternative=out.alternative, extensions={**own, **more, **(extensions or {})},
        ))

    def validate(self, insight: Insight, payload: dict[str, Any], llm, spec: ModelSpec, config: dict | None = None) -> dict[str, Any]:
        """Second opinion from the configured validation model: is the insight supported by the data?
        The result is stored under ``extensions.validation``; a failing validator never drops the insight."""
        started = time.perf_counter()
        res = llm.with_structured_output(Verdict, method="json_schema", include_raw=True).invoke([
            SystemMessage(content="You check an analyst's recommendation against the data. Say whether it is supported and list any problems."),
            HumanMessage(content=f"Data (JSON):\n{json.dumps(self.prepare_input(payload), default=str, separators=(',', ':'))}\n\nInsight:\n{insight.model_dump_json()}"),
        ], config=config)
        verdict = res["parsed"]
        if verdict is None:
            raise ValueError(f"the validation model did not return a verdict ({res.get('parsing_error')})")
        tokens_in, tokens_out, cached = _usage(res["raw"])
        return {"model": spec.model_id, "supported": verdict.supported, "issues": verdict.issues, "input_tokens": tokens_in, "output_tokens": tokens_out,
                "usd_estimate": usd_estimate(spec, tokens_in, tokens_out, cached), "latency_ms": int((time.perf_counter() - started) * 1000)}
