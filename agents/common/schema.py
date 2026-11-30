"""The output contract shared by every agent (KAN-25).

Every insight carries the fields below. Agents may add data beneath ``extensions`` only; they may not
remove or rename a shared field, and ``validate_insight`` rejects any object that omits one or adds
an unknown top-level field.
"""
from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError

__all__ = ["Evidence", "CostOfInsight", "Alternative", "EvidenceItem", "ModelOutput", "Insight", "InsightError", "validate_insight"]


class Evidence(BaseModel):
    """A stat or retrieved document backing the recommendation. ``value`` / ``score`` are optional."""
    model_config = ConfigDict(extra="allow")
    type: str
    ref: str


class CostOfInsight(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model: str
    input_tokens: int = Field(ge=0)
    output_tokens: int = Field(ge=0)
    usd_estimate: float | None = Field(default=None, ge=0)  # null until pricing is configured
    latency_ms: int = Field(ge=0)


class Alternative(BaseModel):
    model_config = ConfigDict(extra="forbid")
    description: str
    tradeoff: str


class EvidenceItem(BaseModel):
    """Evidence as the model writes it. Every field is required (use null when unused) so the schema is valid for
    providers' strict structured output, which forbids optional fields and open objects."""
    model_config = ConfigDict(extra="forbid")
    type: str = Field(description='"stat", "candidates", "note" or "retrieved".')
    ref: str = Field(description="What the evidence refers to, e.g. a statistic path, a requisition id or a candidate id.")
    value: float | None = Field(description="Numeric value of a stat, else null.")
    score: float | None = Field(description="Relevance score of a retrieved source, else null.")
    candidate_ids: list[str] | None = Field(description="Candidate ids the evidence is about, else null.")
    text: str | None = Field(description="A short quote of a note, else null.")

    def to_evidence(self) -> Evidence:
        return Evidence(**{k: v for k, v in self.model_dump().items() if v is not None})


class ModelOutput(BaseModel):
    """What the model is asked to produce; the framework adds agent, run_id and cost_of_insight."""
    model_config = ConfigDict(extra="forbid")
    recommendation: str = Field(description="One clear, actionable recommendation grounded in the data.")
    evidence: list[EvidenceItem] = Field(description="Stats or sources that back the recommendation.")
    confidence: float = Field(description="Confidence from 0 to 1.")
    alternative: Alternative = Field(description="A cheaper or different way to get the insight, with its trade-off.")
    extensions_json: str = Field(description="Agent-specific extra data as a JSON object encoded in a string; use \"{}\" if none.")


class Insight(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent: str = Field(min_length=1)
    run_id: str = Field(min_length=1)
    recommendation: str = Field(min_length=1)
    evidence: list[Evidence]
    confidence: float = Field(ge=0, le=1)
    cost_of_insight: CostOfInsight
    alternative: Alternative
    extensions: dict[str, Any] = Field(default_factory=dict)


class InsightError(ValueError):
    pass


def validate_insight(obj: dict | Insight) -> Insight:
    """Validates an insight object against the shared contract, raising InsightError if it breaks it."""
    if isinstance(obj, Insight):
        obj = obj.model_dump()
    try:
        return Insight.model_validate(obj)
    except ValidationError as e:
        raise InsightError("; ".join(f"{'.'.join(map(str, x['loc']))}: {x['msg']}" for x in e.errors())) from e
