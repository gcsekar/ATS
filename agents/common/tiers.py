"""Model tiers: each agent runs on a small, medium or large model, selectable per agent."""
from __future__ import annotations

import os
from dataclasses import dataclass

TIERS = ("small", "medium", "large")
DEFAULT_TIER = "small"
DEFAULT_MODELS = {  # anthropic defaults; other providers must set AGENT_MODEL_<TIER>
    "small": "claude-haiku-5-5",
    "medium": "claude-sonnet-5-5",
    "large": "claude-opus-5-5",
}


def provider() -> str:
    return os.environ.get("AGENTS_PROVIDER", "anthropic")


def model_for(tier: str) -> str:
    if tier not in TIERS:
        raise ValueError(f"tier must be one of {', '.join(TIERS)} (got {tier!r})")
    env = os.environ.get(f"AGENT_MODEL_{tier.upper()}")
    if env:
        return env
    if provider() == "anthropic":
        return DEFAULT_MODELS[tier]
    raise ValueError(f"Set AGENT_MODEL_{tier.upper()} for provider {provider()!r}")


def tier_for(agent: str, overrides: dict[str, str] | None = None, default: str = DEFAULT_TIER) -> str:
    """Precedence: explicit override (CLI) > AGENT_TIER_<NAME> env var > the agent's default tier."""
    tier = (overrides or {}).get(agent) or os.environ.get(f"AGENT_TIER_{agent.upper()}") or default
    if tier not in TIERS:
        raise ValueError(f"tier for {agent} must be one of {', '.join(TIERS)} (got {tier!r})")
    return tier


@dataclass(frozen=True)
class ModelSpec:
    """A model an agent can run on, with its price in USD per 1M tokens (None when unpriced)."""
    provider: str            # langchain provider key: anthropic, openai
    model_id: str            # API model id
    label: str = ""          # display name
    input_cost: float | None = None
    cached_input_cost: float | None = None
    output_cost: float | None = None


PROVIDER_KEYS = {"anthropic": "anthropic", "openai": "openai"}


def spec_from_row(row) -> ModelSpec:
    return ModelSpec(provider=PROVIDER_KEYS.get(row["provider"].lower(), row["provider"].lower()), model_id=row["model_id"], label=row["model"],
                     input_cost=row["input_cost"], cached_input_cost=row["cached_input_cost"], output_cost=row["output_cost"])


def spec_for_tier(tier: str, pricing: dict[str, ModelSpec] | None = None, tier_models: dict[str, ModelSpec] | None = None) -> ModelSpec:
    """The model for a tier: the model tagged as that tier's default in LLM Pricing, else AGENT_MODEL_<TIER> / the built-in default,
    priced from the pricing table when it is listed there."""
    if tier not in TIERS:
        raise ValueError(f"tier must be one of {', '.join(TIERS)} (got {tier!r})")
    if tier_models and tier_models.get(tier):
        return tier_models[tier]
    model_id = model_for(tier)
    priced = (pricing or {}).get(model_id)
    return priced if priced else ModelSpec(provider=provider(), model_id=model_id, label=model_id)


def make_model(spec: ModelSpec):
    """Builds the chat model for a spec."""
    from langchain.chat_models import init_chat_model
    kwargs = {}
    # Some models only accept their default temperature, so none is sent unless AGENT_TEMPERATURE is set.
    if os.environ.get("AGENT_TEMPERATURE"):
        kwargs["temperature"] = float(os.environ["AGENT_TEMPERATURE"])
    return init_chat_model(spec.model_id, model_provider=spec.provider, **kwargs)


def usd_estimate(spec: ModelSpec, input_tokens: int, output_tokens: int, cached_tokens: int = 0) -> float | None:
    """Cost from the spec's prices (USD per 1M tokens); None if the model has no price."""
    if spec.input_cost is None or spec.output_cost is None:
        return None
    cached = min(cached_tokens, input_tokens)
    cached_price = spec.cached_input_cost if spec.cached_input_cost is not None else spec.input_cost
    return round(((input_tokens - cached) * spec.input_cost + cached * cached_price + output_tokens * spec.output_cost) / 1e6, 6)
