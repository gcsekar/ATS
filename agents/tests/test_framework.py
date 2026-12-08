import json
import sqlite3
from datetime import datetime, timezone

import pytest

from common import db
from common.base_agent import BaseAgent
from common.schema import InsightError, validate_insight
from common.tiers import tier_for
from orchestrator import graph
from orchestrator.payload import build_master_payload
from orchestrator.registry import discover
from tests.conftest import FakeLLM

GOOD = {
    "agent": "rejection_pattern", "run_id": "2026-11-16T06:00Z-a13f", "recommendation": "Rewrite the JD.",
    "evidence": [{"type": "stat", "ref": "rejections.screen", "value": 0.41}, {"type": "retrieved", "ref": "kb:x", "score": 0.82}],
    "confidence": 0.68,
    "cost_of_insight": {"model": "claude-haiku-5-5", "input_tokens": 2140, "output_tokens": 310, "usd_estimate": 0.0031, "latency_ms": 1870},
    "alternative": {"description": "Use the small tier.", "tradeoff": "Lower cost."}, "extensions": {"stage_breakdown": {"screen": 0.41}},
}


def test_contract_accepts_the_documented_example_and_extensions():
    assert validate_insight(GOOD).extensions["stage_breakdown"]["screen"] == 0.41


@pytest.mark.parametrize("field", ["agent", "run_id", "recommendation", "evidence", "confidence", "cost_of_insight", "alternative"])
def test_contract_rejects_a_missing_shared_field(field):
    bad = {k: v for k, v in GOOD.items() if k != field}
    with pytest.raises(InsightError):
        validate_insight(bad)


def test_contract_rejects_renamed_field_and_unknown_top_level_field():
    renamed = {("advice" if k == "recommendation" else k): v for k, v in GOOD.items()}
    with pytest.raises(InsightError):
        validate_insight(renamed)
    with pytest.raises(InsightError):
        validate_insight({**GOOD, "extra_top_level": 1})
    bad_cost = {**GOOD, "cost_of_insight": {k: v for k, v in GOOD["cost_of_insight"].items() if k != "latency_ms"}}
    with pytest.raises(InsightError):
        validate_insight(bad_cost)


def test_master_payload_has_only_active_requisitions_with_sla_and_channels(db_file):
    conn = db.connect_ro(db_file)
    p = build_master_payload(conn, "run-1", datetime(2026, 1, 8, tzinfo=timezone.utc))
    assert [r["req_id"] for r in p["requisitions"]] == ["REQ-0001"]  # not Fulfilled, not history
    ann, bob = p["requisitions"][0]["candidates"]
    assert ann["first_name"] == "Ann" and "name" not in ann
    assert ann["status"] == "Active" and ann["current_stage"] == "Interview"
    screen, interview = ann["workflow"]
    assert (screen["baseline_sla_days"], screen["current_sla_days"], screen["sla_delay_days"], screen["notes"]) == (3, 4, 1, "Good fit.")
    assert interview["in_progress"] and interview["baseline_sla_days"] == 5 and interview["current_sla_days"] == 3.0 and interview["sla_delay_days"] == 0
    assert bob["status"] == "Rejected" and bob["rejection"]["reason_code"] == "Weak."
    assert p["sourcing_channels"] == [{"name": "Dice", "category": "Job Board", "role_family": "Engineering", "levels": ["Senior (L4–L5)"], "description": "tech board"}]
    assert p["sla_flow"][0] == {"step": "Screen", "baseline_sla_days": 3, "rejection_steps": ["Screen Rejected"]}
    json.dumps(p)


def test_tier_precedence(monkeypatch):
    assert tier_for("sourcing") == "small"
    monkeypatch.setenv("AGENT_TIER_SOURCING", "medium")
    assert tier_for("sourcing") == "medium"
    assert tier_for("sourcing", {"sourcing": "large"}) == "large"
    with pytest.raises(ValueError):
        tier_for("sourcing", {"sourcing": "huge"})


def test_registry_finds_the_five_agents():
    agents = discover()
    assert set(agents) == {"sourcing", "rejection_pattern", "panel_load", "offer_insights", "pipeline_health"}
    assert sorted(n for n, a in agents.items() if a.implemented) == ["offer_insights", "panel_load", "pipeline_health", "rejection_pattern", "sourcing"]


class DemoAgent(BaseAgent):
    name = "demo"
    description = "demo"
    system_prompt = "You are a demo agent."
    implemented = True


class BrokenAgent(DemoAgent):
    name = "broken"

    def run(self, *a, **k):
        raise RuntimeError("boom")


def test_run_shares_run_id_stores_insights_and_isolates_failures(db_file):
    llm = FakeLLM()
    seen = []
    result = graph.run(tiers={"demo": "medium"}, db_path=db_file, model_factory=lambda spec: seen.append(spec.model_id) or llm,
                       registry={"demo": DemoAgent(), "broken": BrokenAgent(), "later": type("L", (BaseAgent,), {"name": "later"})()})
    assert result["status"] == "partial" and result["insights_stored"] == 1
    assert result["skipped_not_implemented"] == ["later"]
    assert result["models"]["demo"] == {"execution": "claude-sonnet-5-5", "validation": None, "source": "cli"}
    assert result["models"]["broken"]["execution"] == "claude-haiku-5-5" and "claude-sonnet-5-5" in seen
    assert result["errors"] == [{"agent": "broken", "error": "RuntimeError: boom"}]
    # the model sees the master payload
    assert "REQ-0001" in llm.calls[0][1].content and "sourcing_channels" in llm.calls[0][1].content

    c = sqlite3.connect(db_file)
    c.row_factory = sqlite3.Row
    row = c.execute("SELECT * FROM agent_insights").fetchone()
    assert row["run_id"] == result["run_id"] and row["agent"] == "demo"
    cost = json.loads(row["cost_of_insight"])
    # 100 input + 20 output tokens at Sonnet 5.5 prices from the LLM pricing table ($2 / $10 per 1M)
    assert (cost["model"], cost["input_tokens"], cost["output_tokens"], cost["usd_estimate"]) == ("claude-sonnet-5-5", 100, 20, 0.0004)
    assert json.loads(row["extensions"]) == {"k": 1}
    run = c.execute("SELECT * FROM agent_runs").fetchone()
    assert run["status"] == "partial" and run["requisition_count"] == 1 and json.loads(run["tiers"])["demo"]["execution"] == "claude-sonnet-5-5"


def test_agent_configuration_from_the_database_drives_models_and_validation(db_file):
    c = sqlite3.connect(db_file)
    # the middleware seeds the LLM pricing table; point the demo agent at two of its models
    ids = {r[0]: r[1] for r in c.execute("SELECT model_id, id FROM llm_pricing")}
    c.execute("INSERT INTO agent_config (agent, execution_model_id, validation_model_id) VALUES ('demo', ?, ?)", (ids["gpt-6.1-terra"], ids["claude-haiku-5-5"]))
    c.commit()
    c.close()
    llms = {}

    class Verdicts(FakeLLM):
        def with_structured_output(self, schema, include_raw=False, method=None):
            if schema.__name__ == "Verdict":
                outer = self

                class R:
                    def invoke(self, messages, config=None):
                        from langchain_core.messages import AIMessage
                        return {"raw": AIMessage(content="", usage_metadata={"input_tokens": 1000, "output_tokens": 100, "total_tokens": 1100,
                                                                              "input_token_details": {"cache_read": 500}}),
                                "parsed": schema(supported=False, issues=["evidence 1 is not in the data"])}
                return R()
            return super().with_structured_output(schema, include_raw, method)

    result = graph.run(db_path=db_file, model_factory=lambda spec: llms.setdefault(spec.model_id, Verdicts()),
                       registry={"demo": DemoAgent()})
    assert result["models"]["demo"] == {"execution": "gpt-6.1-terra", "validation": "claude-haiku-5-5", "source": "config"}
    assert set(llms) == {"gpt-6.1-terra", "claude-haiku-5-5", "claude-sonnet-5-5"}  # the last one judges the run: no orchestrator model configured, so the medium tier
    assert result["models"]["orchestrator"]["validation"] == "claude-sonnet-5-5" and result["run_analysis"] == "complete"
    row = sqlite3.connect(db_file).execute("SELECT cost_of_insight, extensions FROM agent_insights").fetchone()
    assert json.loads(row[0])["model"] == "gpt-6.1-terra" and json.loads(row[0])["usd_estimate"] == 0.0002  # (100*1 + 20*5) per 1M
    v = json.loads(row[1])["validation"]
    # 500 uncached at $0.10, 500 cached at $0.01, 100 output at $0.50 (per 1M)
    assert (v["model"], v["supported"], v["issues"], v["usd_estimate"]) == ("claude-haiku-5-5", False, ["evidence 1 is not in the data"], 0.000105)


def test_tier_default_tagged_in_llm_pricing_is_used_when_not_configured(db_file):
    c = sqlite3.connect(db_file)
    c.execute("UPDATE llm_pricing SET default_tier = NULL WHERE default_tier = 'small'")
    c.execute("UPDATE llm_pricing SET default_tier = 'small' WHERE model_id = 'gpt-6-luna'")  # OpenAI, priced $0.10 / $0.50
    c.commit()
    c.close()
    seen = []
    result = graph.run(db_path=db_file, model_factory=lambda spec: seen.append(spec) or FakeLLM(), registry={"demo": DemoAgent()})
    assert result["models"]["demo"] == {"execution": "gpt-6-luna", "validation": None, "source": "tier"}
    assert seen[0].provider == "openai" and seen[0].output_cost == 0.5
    cost = json.loads(sqlite3.connect(db_file).execute("SELECT cost_of_insight FROM agent_insights").fetchone()[0])
    assert cost["usd_estimate"] == 0.00002  # (100*0.1 + 20*0.5) per 1M


def test_run_with_no_implemented_agents_still_completes(db_file):
    class Placeholder(BaseAgent):
        name = "placeholder"
        description = "not built yet"
        implemented = False

    placeholders = {"placeholder": Placeholder()}
    result = graph.run(db_path=db_file, model_factory=lambda s: FakeLLM(), registry=placeholders)
    assert result["status"] == "completed" and result["insights_stored"] == 0 and len(result["skipped_not_implemented"]) == 1


def test_unknown_agent_is_rejected(db_file):
    with pytest.raises(ValueError):
        graph.run(only=["nope"], db_path=db_file)


def test_payload_has_no_full_name_or_contact_details(db_file):
    c = sqlite3.connect(db_file)
    c.execute("UPDATE candidates SET name = 'Ann Marie Lee', skill_desc = 'Reach Ann Marie Lee at ann.lee@example.com or +1 (415) 555-0134. Node.' WHERE id = 1")
    c.execute("UPDATE stage_events SET feedback = 'Ann Marie Lee impressed; Lee knows Node. Ann was quick.' WHERE candidate_id = 1 AND stage = 'Screen'")
    c.execute("UPDATE candidates SET name = 'Bob Stone' WHERE id = 2")
    c.execute("UPDATE rejections SET reason_code = 'Bob Stone lacked depth' WHERE candidate_id = 2")
    c.commit()
    p = build_master_payload(db.connect_ro(db_file), "run-1", datetime(2026, 1, 8, tzinfo=timezone.utc))
    text = json.dumps(p)
    for pii in ("Ann Marie Lee", "Bob Stone", "Lee", "Stone", "ann.lee@example.com", "555-0134", "Marie"):
        assert pii not in text, pii
    ann, bob = p["requisitions"][0]["candidates"]
    assert ann["workflow"][0]["notes"] == "Ann impressed; the candidate knows Node. Ann was quick."  # first name is fine
    assert bob["first_name"] == "Bob" and bob["rejection"]["reason_code"] == "Bob lacked depth"
    assert all("name" not in cand for cand in (ann, bob))


def test_make_model_does_not_send_a_temperature_unless_configured(monkeypatch):
    import common.tiers as tiers
    captured = {}
    import langchain.chat_models as cm
    monkeypatch.setattr(cm, "init_chat_model", lambda model, **kw: captured.update(model=model, **kw) or object())
    spec = tiers.ModelSpec(provider="openai", model_id="gpt-x")
    monkeypatch.delenv("AGENT_TEMPERATURE", raising=False)
    tiers.make_model(spec)
    assert "temperature" not in captured and captured["model_provider"] == "openai"
    monkeypatch.setenv("AGENT_TEMPERATURE", "0.2")
    tiers.make_model(spec)
    assert captured["temperature"] == 0.2


def _strict_ok(node, path="$"):
    """OpenAI strict structured output: every object has additionalProperties false and lists all its properties as required."""
    if isinstance(node, dict):
        if node.get("type") == "object" or "properties" in node:
            assert node.get("additionalProperties") is False, f"{path}: additionalProperties must be false"
            assert set(node.get("properties", {})) == set(node.get("required", [])), f"{path}: all properties must be required"
        for k, v in node.items():
            _strict_ok(v, f"{path}.{k}")
    elif isinstance(node, list):
        for i, v in enumerate(node):
            _strict_ok(v, f"{path}[{i}]")


def test_model_facing_schemas_are_valid_for_strict_structured_output():
    from common.base_agent import Verdict
    from common.schema import ModelOutput
    for model in (ModelOutput, Verdict):
        _strict_ok(model.model_json_schema())


def test_extensions_json_is_parsed_and_merged_with_framework_fields(db_file):
    from common.schema import Alternative, ModelOutput
    llm = FakeLLM(ModelOutput(recommendation="r", evidence=[], confidence=1.4, alternative=Alternative(description="d", tradeoff="t"),
                              extensions_json='{"bottlenecks": [{"cause": "other"}]}'))
    ins = DemoAgent().insight_from([], "run-1", llm, __import__("common.tiers", fromlist=["ModelSpec"]).ModelSpec(provider="x", model_id="m"), extensions={"req_id": "REQ-1"})
    assert ins.extensions == {"bottlenecks": [{"cause": "other"}], "req_id": "REQ-1"} and ins.confidence == 1.0
    bad = FakeLLM(ModelOutput(recommendation="r", evidence=[], confidence=0.5, alternative=Alternative(description="d", tradeoff="t"), extensions_json="not json"))
    assert DemoAgent().insight_from([], "run-1", bad, __import__("common.tiers", fromlist=["ModelSpec"]).ModelSpec(provider="x", model_id="m")).extensions == {"unparsed_extensions": "not json"}


def test_default_prompt_version_from_the_database_is_used_and_recorded(db_file):
    c = sqlite3.connect(db_file)
    c.execute("INSERT INTO agent_prompts (agent, name, prompt, is_base, is_default) VALUES ('demo', 'Base prompt', 'base text', 1, 0)")
    c.execute("INSERT INTO agent_prompts (agent, name, prompt, is_base, is_default) VALUES ('demo', 'Terse', 'Be terse.', 0, 1)")
    c.commit()
    c.close()
    llm = FakeLLM()
    graph.run(db_path=db_file, model_factory=lambda spec: llm, registry={"demo": DemoAgent()})
    assert llm.calls[0][0].content.startswith("Be terse.")
    ext = json.loads(sqlite3.connect(db_file).execute("SELECT extensions FROM agent_insights").fetchone()[0])
    assert ext["prompt_version"]["name"] == "Terse"


# ---- warnings about missing API keys ----

def test_missing_llm_keys_are_reported_for_the_providers_in_use(monkeypatch):
    from common.env_check import llm_key_warnings, tracing_warnings
    from common.tiers import ModelSpec
    for k in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "LANGSMITH_TRACING", "LANGCHAIN_TRACING_V2", "LANGSMITH_API_KEY", "LANGCHAIN_API_KEY"):
        monkeypatch.delenv(k, raising=False)
    a, o = ModelSpec(provider="anthropic", model_id="a"), ModelSpec(provider="openai", model_id="o")
    models = {"sourcing": (a, o), "panel_load": (a, None), "orchestrator": (o,)}
    w = llm_key_warnings(models)
    assert len(w) == 2 and "ANTHROPIC_API_KEY" in w[0] and "panel_load, sourcing" in w[0] and "OPENAI_API_KEY" in w[1] and "orchestrator, sourcing" in w[1]
    monkeypatch.setenv("ANTHROPIC_API_KEY", "k")
    assert [x.split()[0] for x in llm_key_warnings(models)] == ["OPENAI_API_KEY"]
    monkeypatch.setenv("OPENAI_API_KEY", "   ")  # blank counts as missing
    assert len(llm_key_warnings(models)) == 1
    monkeypatch.setenv("OPENAI_API_KEY", "k")
    assert llm_key_warnings(models) == []
    assert "no known API key" in llm_key_warnings({"x": (ModelSpec(provider="mystery", model_id="m"),)})[0]
    # LangSmith: only when tracing is on
    assert tracing_warnings() == []
    monkeypatch.setenv("LANGSMITH_TRACING", "TRUE")
    assert "LANGSMITH_API_KEY" in tracing_warnings()[0]
    monkeypatch.setenv("LANGSMITH_API_KEY", "ls")
    assert tracing_warnings() == []


def test_a_run_warns_before_calling_any_model_when_a_key_is_missing(db_file, monkeypatch, caplog):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("LANGSMITH_TRACING", raising=False)
    calls = []
    with caplog.at_level("WARNING"):
        result = graph.run(db_path=db_file, model_factory=lambda s: calls.append(1) or FakeLLM(), registry={"demo": DemoAgent()})
    assert result["status"] == "completed"  # a warning never stops the run
    assert any("API_KEY is not set" in w and "demo" in w for w in result["warnings"])
    assert any("API_KEY is not set" in r.message for r in caplog.records)
