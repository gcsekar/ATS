import json
import sqlite3

from langchain_core.messages import AIMessage

from common import db
from orchestrator import graph
from orchestrator.judge import RunJudgment, rates
from tests.conftest import FakeLLM
from tests.test_framework import DemoAgent


def analysis_of(db_file):
    r = sqlite3.connect(db_file).execute("SELECT status, model, analysis, error FROM run_analysis").fetchone()
    return r[0], r[1], json.loads(r[2]) if r[2] else None, r[3]


def test_every_run_is_judged_and_the_rates_are_stored(db_file):
    result = graph.run(db_path=db_file, model_factory=lambda s: FakeLLM(), registry={"demo": DemoAgent()})
    assert result["status"] == "completed" and result["run_analysis"] == "complete"
    status, model, a, _ = analysis_of(db_file)
    assert status == "complete" and a["overall_trust"] == "High" and a["unjudged_insight_ids"] == []
    assert a["rates"]["overall"] == {"judged": 1, "actionable_pct": 100.0, "grounded_pct": 100.0, "claims_free_pct": 100.0, "unsupported_claims": 0, "fully_sound_pct": 100.0}
    assert list(a["rates"]["by_agent"]) == ["demo"] and a["cost"]["input_tokens"] == 50


def test_the_judge_uses_the_model_configured_for_the_orchestrator_and_its_default_prompt_version(db_file):
    c = sqlite3.connect(db_file)
    ids = {r[0]: r[1] for r in c.execute("SELECT model_id, id FROM llm_pricing")}
    c.execute("INSERT INTO agent_config (agent, execution_model_id, validation_model_id) VALUES ('orchestrator', NULL, ?)", (ids["gpt-6.1-terra"],))
    c.execute("INSERT INTO agent_prompts (agent, name, prompt, is_base, is_default) VALUES ('orchestrator', 'Base prompt', 'base', 1, 0), ('orchestrator', 'Strict', 'Judge strictly.', 0, 1)")
    c.commit()
    c.close()
    llms = {}
    result = graph.run(db_path=db_file, model_factory=lambda s: llms.setdefault(s.model_id, FakeLLM()), registry={"demo": DemoAgent()})
    assert result["models"]["orchestrator"] == {"execution": None, "validation": "gpt-6.1-terra", "source": "config"}
    judge_calls = llms["gpt-6.1-terra"].calls
    assert len(judge_calls) == 1 and judge_calls[0][0].content == "Judge strictly."
    status, model, a, _ = analysis_of(db_file)
    assert model == "gpt-6.1-terra" and a["prompt_version"]["name"] == "Strict"


def test_the_judge_sees_each_insight_with_its_evidence_and_the_agents_own_check(db_file):
    llm = FakeLLM()
    graph.run(db_path=db_file, model_factory=lambda s: llm, registry={"demo": DemoAgent()})
    sent = json.loads(llm.calls[-1][1].content.split("\n", 1)[1])
    i = sent["insights"][0]
    assert i["agent"] == "demo" and i["insight_id"] == 1 and i["evidence"] and i["recommendation"]
    assert "REQ-0001" in sent["requisition_facts"] and sent["requisition_facts"]["REQ-0001"]["active_stats"]["candidates"] == 2
    assert "Ann" not in json.dumps(sent)  # no candidate names go to the judge


def test_a_failing_judge_keeps_the_insights_and_makes_the_run_partial(db_file):
    class JudgeDown(FakeLLM):
        def with_structured_output(self, schema, include_raw=False, method=None):
            if schema is RunJudgment:
                raise RuntimeError("judge down")
            return super().with_structured_output(schema, include_raw, method)

    result = graph.run(db_path=db_file, model_factory=lambda s: JudgeDown(), registry={"demo": DemoAgent()})
    assert result["status"] == "partial" and result["insights_stored"] == 1 and result["run_analysis"] == "failed"
    assert "run judgment failed: RuntimeError: judge down" in result["errors"][0]["error"]
    status, _, a, err = analysis_of(db_file)
    assert status == "failed" and a is None and "judge down" in err
    assert sqlite3.connect(db_file).execute("SELECT COUNT(*) FROM agent_insights").fetchone()[0] == 1


def test_a_run_without_insights_is_skipped(db_file):
    result = graph.run(db_path=db_file, model_factory=lambda s: FakeLLM(), registry={})
    assert result["run_analysis"] == "skipped" and result["status"] == "completed"


def test_insights_the_judge_leaves_out_are_listed_and_unknown_ids_ignored(db_file):
    class Partial(FakeLLM):
        def with_structured_output(self, schema, include_raw=False, method=None):
            if schema is RunJudgment:
                class R:
                    def invoke(self, messages, config=None):
                        j = dict(insight_id=999, actionable=True, actionable_reason="x", grounded=True, grounded_reason="x", unsupported_claims=[])
                        return {"raw": AIMessage(content=""), "parsed": RunJudgment(overall_trust="Fine", overall_summary="s", insights=[j], agents=[], cross_agent_issues=[], top_actions=[])}
                return R()
            return super().with_structured_output(schema, include_raw, method)

    graph.run(db_path=db_file, model_factory=lambda s: Partial(), registry={"demo": DemoAgent()})
    _, _, a, _ = analysis_of(db_file)
    assert a["insights"] == [] and a["unjudged_insight_ids"] == [1] and a["overall_trust"] == "Review needed"  # an invalid label is not trusted


def test_rates_are_computed_in_code():
    insights = [{"id": 1, "agent": "a"}, {"id": 2, "agent": "a"}, {"id": 3, "agent": "b"}]
    js = [dict(insight_id=1, actionable=True, grounded=True, unsupported_claims=[]),
          dict(insight_id=2, actionable=False, grounded=True, unsupported_claims=["x", "y"]),
          dict(insight_id=3, actionable=True, grounded=False, unsupported_claims=[])]
    r = rates(js, insights)
    assert r["overall"] == {"judged": 3, "actionable_pct": 66.7, "grounded_pct": 66.7, "claims_free_pct": 66.7, "unsupported_claims": 2, "fully_sound_pct": 33.3}
    assert r["by_agent"]["a"]["actionable_pct"] == 50.0 and r["by_agent"]["b"]["grounded_pct"] == 0.0
