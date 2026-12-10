"""Base class for every downstream agent (KAN-25).

A sub-agent only declares its name, description and prompt. The framework supplies the master payload,
the model for the selected tier, the shared output contract, the run_id and the cost of the insight.
"""
from __future__ import annotations

import json
import logging
import time
import contextvars
from concurrent.futures import ThreadPoolExecutor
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
    supported: bool = Field(description="True if the recommendation follows from the computed data and its evidence is accurate. False only for a material problem.")
    issues: list[str] = Field(description="Material problems only, most important first, at most 5; an empty list if there are none.")


MAX_PARALLEL = 3  # requisitions analysed at the same time by one agent, and insights validated at the same time

VALIDATION_PROMPT = """You check an analyst's recommendation against the data the analyst was given. Say whether it is supported and list the problems that matter.

Weigh the evidence in this order. Computed figures (statistics, rates, shares, counts, benchmark comparisons and the results of tools) are the most reliable evidence: they describe the pattern across many cases, and the analyst was told to prefer them. Remarks (notes and comments about one candidate or step) show what happened at one moment and are less representative. So:
- Check the recommendation's numbers, names and claims against the computed data. A claim that matches the computed data is supported even if a remark about one candidate points the other way. A claim that rests only on a remark, against what the computed data shows, is not supported.
- Figures that came from the statistics or from tool results are computed: accept them as given. Do not report a figure as unverifiable just because you cannot recompute it from the candidate details.
- Do not report a point only because a remark disagrees with a computed figure.
- A note is written when its step starts or ends and is not updated, so "today" or "in progress" in it refers to the date the step was entered, not the run date. Do not report a mismatch between such a note and the days in the step.

Do not raise unnecessary alerts. Report only material problems: a statement contradicted by the computed data, a number, candidate, channel or interviewer that is not in the data, or evidence that does not say what is claimed. Wording and style, rounding, a different but reasonable emphasis, an alternative you would have preferred, and a confidence you would have set a little differently are not problems. A small sample is a reason to word a claim carefully, not a problem by itself unless the analyst presents it as certain. If there are no material problems, say supported and return an empty list. At most 5 problems, most important first, each one specific."""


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
    uses_other_insights: bool = False  # True: runs after the other agents and is given their insights as payload["other_insights"]

    def __init__(self):
        self._seen: dict[tuple[str, str | None], str] = {}  # (run_id, req_id) -> what the model was shown, until the validator has used it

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

    def run_tools(self, llm, config: dict | None, human_text: str, tools: list, max_rounds: int = 4, max_calls: int = 24) -> tuple[list[dict[str, Any]], dict[str, int]]:
        """Lets the model call ``tools`` (LangChain tools) until it stops asking or the limits are reached. Returns what was called ({"tool", "args",
        "result"}) and the usage of the model calls, to be added to the insight's cost. A tool that fails reports the error to the model instead of raising."""
        from langchain_core.messages import ToolMessage
        usage = {"input": 0, "output": 0, "cached": 0, "latency_ms": 0}
        started = time.perf_counter()
        by_name = {t.name: t for t in tools}
        bound = llm.bind_tools(tools)
        messages = [SystemMessage(content=self.system_prompt), HumanMessage(content=human_text)]
        results: list[dict[str, Any]] = []
        for _ in range(max_rounds):
            ai = bound.invoke(messages, config=config)
            i, o, cached = _usage(ai)
            usage["input"] += i; usage["output"] += o; usage["cached"] += cached
            wanted = getattr(ai, "tool_calls", None) or []
            if not wanted:
                break
            messages.append(ai)
            for call in wanted:
                if len(results) >= max_calls:
                    messages.append(ToolMessage(content='{"error":"too many tool calls"}', tool_call_id=call["id"]))
                    continue
                tool = by_name.get(call["name"])
                try:
                    content = tool.invoke(call["args"]) if tool else json.dumps({"error": f"unknown tool {call['name']}"})
                except Exception as e:
                    content = json.dumps({"error": f"{type(e).__name__}: {e}"})
                results.append({"tool": call["name"], "args": call["args"], "result": content})
                messages.append(ToolMessage(content=content, tool_call_id=call["id"]))
        usage["latency_ms"] = int((time.perf_counter() - started) * 1000)
        return results, usage

    def per_requisition(self, payload: dict[str, Any], run_id: str, llm, spec: ModelSpec, config: dict | None, db_path, build, gather=None) -> list[Insight]:
        """One insight per active requisition, each from its own model call. ``build(conn, req)`` returns the data
        sent to the model and the extensions to store. One requisition failing does not stop the others."""
        from . import db  # local import: db does not depend on agents
        if db_path is None:
            raise ValueError(f"the {self.name} agent needs db_path to read historical requisitions")
        self._seen = {k: v for k, v in self._seen.items() if k[0] == run_id}  # nothing is kept from earlier runs
        insights, errors = [], []

        def one(req):
            conn = db.connect_ro(db_path)  # one connection per requisition: the requisitions run in parallel threads
            try:
                body, extensions = build(conn, req)
                extra, usage = gather(conn, req, body) if gather else (None, None)
                text = f"Data (JSON):\n{json.dumps(body, default=str, separators=(',', ':'))}" + (f"\n\n{extra}" if extra else "")
                self._seen[(run_id, req["req_id"])] = text  # kept for the validator, which is shown the same data
                messages = [SystemMessage(content=f"{self.system_prompt}\n\nReply in the required output format."), HumanMessage(content=text)]
                return self.insight_from(messages, run_id, llm, spec, config, extensions={"req_id": req["req_id"], **extensions}, prior_usage=usage), None
            except Exception as e:
                log.warning("%s: %s failed: %s", self.name, req["req_id"], e)
                return None, f"{req['req_id']}: {type(e).__name__}: {e}"
            finally:
                conn.close()

        # at most MAX_PARALLEL requisitions at a time (model rate limits); results keep the order of the requisitions
        with ThreadPoolExecutor(max_workers=MAX_PARALLEL) as pool:
            # each task runs in a copy of the caller's context, so the traces stay nested under the agent's run
            futures = [pool.submit(contextvars.copy_context().run, one, req) for req in payload["requisitions"]]
            for insight, error in (f.result() for f in futures):
                if insight is not None:
                    insights.append(insight)
                if error:
                    errors.append(error)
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
                     extensions: dict[str, Any] | None = None, prior_usage: dict[str, int] | None = None) -> Insight:
        """Calls the model once and wraps its answer in the shared contract (agent, run_id, cost_of_insight). ``prior_usage`` ({"input", "output",
        "cached", "latency_ms"}) is what earlier calls for the same insight used (tool calls); it is added to the cost."""
        structured = llm.with_structured_output(self.output_schema, method="json_schema", include_raw=True)
        started = time.perf_counter()
        res = structured.invoke(messages, config=config)
        latency_ms = int((time.perf_counter() - started) * 1000)
        out = res["parsed"]
        if out is None:
            raise ValueError(f"{self.name}: the model did not return a valid insight ({res.get('parsing_error')})")
        tokens_in, tokens_out, cached = _usage(res["raw"])
        if prior_usage:
            tokens_in += prior_usage.get("input", 0)
            tokens_out += prior_usage.get("output", 0)
            cached += prior_usage.get("cached", 0)
            latency_ms += prior_usage.get("latency_ms", 0)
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
        """Second opinion from the configured validation model: is the insight supported by the data? The validator is shown what the analyst was shown
        (its data and any tool results), not the whole master payload, so it can see the benchmark and the computed figures the analyst used.
        The result is stored under ``extensions.validation``; a failing validator never drops the insight."""
        started = time.perf_counter()
        seen = self._seen.pop((insight.run_id, insight.extensions.get("req_id")), None)
        data = seen if seen is not None else f"Data (JSON):\n{json.dumps(self.prepare_input(payload), default=str, separators=(',', ':'))}"
        res = llm.with_structured_output(Verdict, method="json_schema", include_raw=True).invoke([
            SystemMessage(content=VALIDATION_PROMPT),
            HumanMessage(content=f"{data}\n\nInsight:\n{insight.model_dump_json()}"),
        ], config=config)
        verdict = res["parsed"]
        if verdict is None:
            raise ValueError(f"the validation model did not return a verdict ({res.get('parsing_error')})")
        tokens_in, tokens_out, cached = _usage(res["raw"])
        return {"model": spec.model_id, "supported": verdict.supported, "issues": verdict.issues, "input_tokens": tokens_in, "output_tokens": tokens_out,
                "usd_estimate": usd_estimate(spec, tokens_in, tokens_out, cached), "latency_ms": int((time.perf_counter() - started) * 1000)}
