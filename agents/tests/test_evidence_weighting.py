import json
import sqlite3

from langchain_core.messages import AIMessage

from common.base_agent import VALIDATION_PROMPT, Verdict
from common.tiers import ModelSpec
from orchestrator.judge import PROMPT as JUDGE_PROMPT
from tests.conftest import FakeLLM
from tests.test_sourcing_tools import NOW, build_master_payload, db, make_history
from sourcing.agent import SourcingAgent


def test_every_agent_prompt_weights_computed_figures_above_remarks():
    from offer_insights.agent import PROMPT as offer
    from panel_load.agent import PROMPT as panel
    from rejection_pattern.agent import PROMPT as rejection
    from sourcing.agent import PROMPT as sourcing

    for name, prompt in (("sourcing", sourcing), ("rejection", rejection), ("offer", offer), ("panel", panel)):
        assert "Evidence weighting: computed figures" in prompt, name
        assert "outrank remarks" in prompt and "never to override it" in prompt and "follow the figure" in prompt and "anecdotal" in prompt, name
        assert "weighting computed figures above remarks" in prompt, name  # and the rules line says it too
    # each one says what that means for its own subject
    assert "delayed share against the benchmark" in sourcing and "tool results" in sourcing
    assert "share of each reject reason code" in rejection
    assert "share of each decline code" in offer
    assert "waiting for the panel" in panel and "tool's free slots" in panel


def test_the_judge_and_the_validators_prefer_computed_data_and_avoid_unnecessary_alerts():
    for text in (JUDGE_PROMPT, VALIDATION_PROMPT):
        assert "Computed figures" in text or "computed figures" in text
        assert "unnecessary alerts" in text and "material" in text.lower()
        assert "rounding" in text and "confidence" in text            # style, rounding and confidence nitpicks are not problems
        assert "cannot recompute" in text or "cannot recompute it" in text or "cannot recompute them" in text
    assert "remark" in VALIDATION_PROMPT and "At most 5 problems" in VALIDATION_PROMPT
    assert "mark the insight grounded and leave the claims list empty" in JUDGE_PROMPT
    assert "do not invent problems either" in JUDGE_PROMPT
    assert "do not repeat that as a problem" in JUDGE_PROMPT         # a point an agent's own check raised only because a remark disagreed


def test_the_validator_sees_what_the_analyst_saw_including_the_benchmark_and_tool_results(db_file):
    make_history(db_file)
    llm = FakeLLM()
    llm.tool_script = [[{"name": "rank_channels_for_requisition", "args": {"top_n": 3}}], []]
    spec = ModelSpec(provider="x", model_id="m")
    agent = SourcingAgent()
    payload = build_master_payload(db.connect_ro(db_file), "r", NOW)
    insight = agent.run(payload, "run-1", llm, spec, db_path=db_file)[0]
    assert ("run-1", "REQ-0001") in agent._seen

    seen = []

    class Validator(FakeLLM):
        def with_structured_output(self, schema, include_raw=False, method=None):
            class R:
                def invoke(self, messages, config=None):
                    seen.append(messages)
                    return {"raw": AIMessage(content="", usage_metadata={"input_tokens": 10, "output_tokens": 2, "total_tokens": 12}), "parsed": Verdict(supported=True, issues=[])}
            return R()

    verdict = agent.validate(insight, payload, Validator(), spec)
    assert verdict["supported"] is True and verdict["issues"] == []
    system, human = seen[0][0].content, seen[0][1].content
    assert system == VALIDATION_PROMPT
    assert "history_benchmark" in human                                    # the benchmark the analyst compared with
    assert "Channel metrics from the historical data" in human and '"tool":"rank_channels_for_requisition"' in human  # and the tool results it used
    assert "Insight:" in human
    assert ("run-1", "REQ-0001") not in agent._seen                        # used once, then released
    # without a remembered input (for example a validator run on its own) it falls back to the master payload
    agent.validate(insight, payload, Validator(), spec)
    assert '"generated_at"' in seen[1][1].content and "history_benchmark" not in seen[1][1].content


def test_nothing_is_kept_from_earlier_runs(db_file):
    make_history(db_file)
    llm = FakeLLM()
    spec = ModelSpec(provider="x", model_id="m")
    agent = SourcingAgent()
    payload = build_master_payload(db.connect_ro(db_file), "r", NOW)
    agent.run(payload, "run-1", llm, spec, db_path=db_file)
    agent.run(payload, "run-2", llm, spec, db_path=db_file)
    assert set(agent._seen) == {("run-2", "REQ-0001")}


def test_a_base_prompt_default_uses_the_current_prompt_file_not_a_stale_database_copy(db_file):
    """The database copy of the base prompt is only refreshed when the Prompts screen is opened; a run must use agents/<agent>/prompt.md."""
    from orchestrator import graph
    from orchestrator.registry import discover
    from tests.test_framework import DemoAgent

    c = sqlite3.connect(db_file)
    c.execute("INSERT INTO agent_prompts (agent, name, prompt, is_base, is_default) VALUES ('demo', 'Base prompt', 'STALE database copy', 1, 1)")
    c.execute("INSERT INTO agent_prompts (agent, name, prompt, is_base, is_default) VALUES ('orchestrator', 'Base prompt', 'STALE judge copy', 1, 1)")
    c.commit()
    c.close()
    llm = FakeLLM()
    graph.run(db_path=db_file, model_factory=lambda s: llm, registry={"demo": DemoAgent()})
    assert llm.calls[0][0].content.startswith("You are a demo agent.")       # the agent's own prompt, not the stale copy
    judge_call = [m for m in llm.calls if "requisition_facts" in m[1].content][0]
    assert judge_call[0].content == JUDGE_PROMPT                              # likewise the judge
    ext = json.loads(sqlite3.connect(db_file).execute("SELECT extensions FROM agent_insights").fetchone()[0])
    assert ext["prompt_version"]["name"] == "Base prompt"                     # which version was in use is still recorded
