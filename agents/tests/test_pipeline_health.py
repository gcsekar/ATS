import json
import sqlite3
from datetime import datetime, timezone

from common import db
from common.schema import Alternative, EvidenceItem
from common.tiers import ModelSpec
from orchestrator import graph
from orchestrator.payload import build_master_payload
from orchestrator.registry import discover
from pipeline_health.agent import HealthOutput, PipelineHealthAgent, compose, headline
from pipeline_health.history import stage_history
from pipeline_health.tools import HealthTools
from tests.conftest import FakeLLM

NOW = datetime(2026, 12, 7, 18, 0, tzinfo=timezone.utc)
SPEC = ModelSpec(provider="x", model_id="m")


def make_world(db_file, target_days=30, roles=2):
    """Requisition 1 (opened Dec 1): Ann is in the last step (hired), Bob was rejected, Cy has been in Screen for 1 day. Ten past candidates
    spent 2 days in Screen and all moved on to Interview."""
    c = sqlite3.connect(db_file)
    c.execute(f"UPDATE requisitions SET opened_at = '2026-12-01T18:00:00.000Z', target_close_days = {target_days}, num_roles = {roles} WHERE id = 1")
    c.execute("DELETE FROM stage_events WHERE candidate_id = 3 OR candidate_id < 10 OR candidate_id >= 100")  # (the world can be rebuilt within a test)
    c.execute("DELETE FROM candidates WHERE id = 4 OR id >= 100")
    c.executescript("""
      INSERT INTO candidates (id, req_id, source_channel, name, skill_desc, applied_at) VALUES (4, 1, 'Dice', 'Cy Cole', 'Go', '2026-12-06T00:00:00.000Z');
      INSERT INTO stage_events (candidate_id, stage, entered_at, exited_at, outcome, feedback, baseline_sla_days, current_sla_days, sla_delay_days) VALUES
        (1, 'Screen', '2026-12-02T00:00:00.000Z', '2026-12-03T00:00:00.000Z', 'Approved', 'Good.', 3, 1, 0),
        (1, 'Interview', '2026-12-03T00:00:00.000Z', NULL, NULL, 'Strong.', NULL, NULL, NULL),
        (2, 'Screen', '2026-12-02T00:00:00.000Z', '2026-12-03T00:00:00.000Z', 'Rejected', 'Weak.', 3, 1, 0),
        (2, 'Screen Rejected', '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z', 'Rejected', 'Weak.', NULL, NULL, NULL),
        (4, 'Screen', '2026-12-06T18:00:00.000Z', NULL, NULL, 'Waiting on the recruiter.', NULL, NULL, NULL);
    """)
    for i in range(10):
        cid = 100 + i
        c.execute("INSERT INTO candidates (id, req_id, source_channel, name, skill_desc, applied_at) VALUES (?, 3, 'Dice', 'H', 'x', '2026-01-01T00:00:00.000Z')", (cid,))
        c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at, exited_at, outcome, current_sla_days) VALUES (?, 'Screen', '2026-01-01T00:00:00.000Z', '2026-01-03T00:00:00.000Z', 'Approved', 2)", (cid,))
        c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at) VALUES (?, 'Interview', '2026-01-03T00:00:00.000Z')", (cid,))
    c.commit()
    c.close()


def payload_of(db_file):
    return build_master_payload(db.connect_ro(db_file), "r", NOW)


def tools_of(db_file):
    p = payload_of(db_file)
    order = [f["step"] for f in p["sla_flow"]]
    req = p["requisitions"][0]
    return HealthTools(req, order, {f["step"]: f["baseline_sla_days"] for f in p["sla_flow"]}, stage_history(db.connect_ro(db_file), req, order), NOW)


def test_history_counts_how_long_steps_took_and_how_many_moved_on(db_file):
    make_world(db_file)
    h = stage_history(db.connect_ro(db_file), payload_of(db_file)["requisitions"][0], ["Screen", "Interview"])
    assert h["requisitions"] == 1 and h["candidates"] == 10
    assert h["durations"]["Screen"] == [2.0] * 10 and (h["entered"]["Screen"], h["advanced"]["Screen"]) == (10, 10)


def test_the_tool_knows_the_days_left_and_the_steps_ahead(db_file):
    make_world(db_file)
    r = tools_of(db_file).assess_fulfillment_risk()
    # Ann is hired, so one of the two roles is left; Cy needs about 1 more day of Screen and then the pass rate is 100%
    assert (r["already_hired"], r["still_needed"], r["target_close_date"], r["days_remaining"], r["overdue"]) == (1, 1, "2026-12-31", 24.0, False)
    assert r["probability_of_missing_pct"] == 0.0 and r["risk_level"] == "low"
    assert r["steps_ahead_of_the_leading_candidates"][0]["candidate_id"] == "CAND-0004"
    assert r["steps_ahead_of_the_leading_candidates"][0]["remaining_steps"] == ["Interview"]
    assert r["candidates_by_stage"] == {"Screen": 1, "Interview": 1}
    assert tools_of(db_file).assess_fulfillment_risk() == r  # the same data always gives the same answer


def test_the_risk_is_certain_when_the_date_has_passed_or_nobody_can_fill_the_role(db_file):
    make_world(db_file, target_days=3)  # target Dec 4, today Dec 7
    r = tools_of(db_file).assess_fulfillment_risk()
    assert (r["overdue"], r["days_remaining"], r["probability_of_missing_pct"], r["risk_level"]) == (True, -3.0, 100.0, "high")
    make_world(db_file, roles=1)  # the one role is already filled by Ann
    r = tools_of(db_file).assess_fulfillment_risk()
    assert (r["still_needed"], r["probability_of_missing_pct"]) == (0, 0.0)
    c = sqlite3.connect(db_file); c.execute("UPDATE stage_events SET outcome = 'Rejected', exited_at = '2026-12-07T00:00:00.000Z' WHERE candidate_id = 4"); c.execute("UPDATE requisitions SET num_roles = 2"); c.commit(); c.close()
    assert tools_of(db_file).assess_fulfillment_risk()["probability_of_missing_pct"] == 100.0  # nobody left in the pipeline


def test_the_recommendation_is_at_most_200_characters_with_the_computed_headline_and_three_bullets():
    risk = {"still_needed": 1, "overdue": False, "days_remaining": 12.0, "probability_of_missing_pct": 62.5}
    text = compose(risk, ["Add an L1 interviewer this week", "- Chase CAND-0064's offer decision.", "• Source five more Staff-level candidates from LinkedIn Recruiter and Insight Global this month"])
    assert text.startswith("62.5% risk of missing target close.\n• Add an L1 interviewer this week\n• Chase CAND-0064's offer decision\n• Source")
    assert len(text) <= 200 and text.count("•") == 3 and text.endswith("…")
    assert len(compose(risk, ["x" * 500] * 5)) <= 200  # more than three, and far too long
    assert headline({**risk, "overdue": True, "days_remaining": -3.0}) == "Target close date passed 3 days ago."
    assert headline({**risk, "still_needed": 0}) == "All roles are filled."


def agent_output(actions=("Add an L1 interviewer", "Chase the open offer", "Source two more candidates")):
    return HealthOutput(actions=list(actions), evidence=[EvidenceItem(type="stat", ref="tool.probability_of_missing_pct", value=0.0, score=None, candidate_ids=None, text=None)], confidence=0.8,
                        alternative=Alternative(description="Wait a week.", tradeoff="Cheaper but later."), extensions_json='{"distribution": "Half in Screen."}')


def test_the_agent_calls_the_tool_and_builds_the_recommendation_from_the_computed_probability(db_file):
    make_world(db_file)
    llm = FakeLLM(agent_output())
    llm.tool_script = [[{"name": "assess_fulfillment_risk", "args": {}}], []]
    payload = {**payload_of(db_file), "other_insights": [{"agent": "sourcing", "req_id": "REQ-0001", "recommendation": "Source from Dice.", "confidence": 0.7, "bottlenecks": []},
                                                          {"agent": "sourcing", "req_id": "REQ-0009", "recommendation": "Other requisition.", "confidence": 0.7, "bottlenecks": []}]}
    (i,) = PipelineHealthAgent().run(payload, "run-1", llm, SPEC, db_path=db_file)
    assert i.recommendation == "0% risk of missing target close.\n• Add an L1 interviewer\n• Chase the open offer\n• Source two more candidates" and len(i.recommendation) <= 200
    assert i.extensions["req_id"] == "REQ-0001" and i.extensions["probability_of_missing_pct"] == 0.0 and i.extensions["risk_level"] == "low"
    assert i.extensions["actions"] == ["Add an L1 interviewer", "Chase the open offer", "Source two more candidates"] and i.extensions["distribution"] == "Half in Screen."
    final = llm.calls[0][1].content
    assert "Tool result from assess_fulfillment_risk." in final and "did not call" not in final and "Source from Dice." in final and "Other requisition." not in final
    assert "Cy Cole" not in final and "CAND-0004" in final
    assert (i.cost_of_insight.input_tokens, i.cost_of_insight.output_tokens) == (160, 30)  # two tool rounds (30/5 each: the call, then DONE) and the final answer (100/20)


def test_the_tool_is_run_for_the_model_when_it_does_not_call_it(db_file):
    make_world(db_file)
    llm = FakeLLM(agent_output())  # no tool script: the model never asks for the tool
    (i,) = PipelineHealthAgent().run(payload_of(db_file), "run-1", llm, SPEC, db_path=db_file)
    assert "did not call it, so it was run for it" in llm.calls[0][1].content and i.extensions["risk"]["still_needed"] == 1


def test_the_pipeline_health_agent_runs_after_the_others_and_is_shown_what_they_found(db_file):
    make_world(db_file)
    seen = {}

    class Other(PipelineHealthAgent.__mro__[1]):  # BaseAgent
        name, description, system_prompt, implemented = "other", "o", "You are other.", True

        def run(self, payload, run_id, llm, spec, config=None, db_path=None):
            insight = super().run(payload, run_id, llm, spec, config)[0]
            insight.extensions["req_id"] = "REQ-0001"
            insight.extensions["bottlenecks"] = [{"cause": "stage_sla", "stage": "Screen", "severity": "high", "description": "Screen is slow."}]
            return [insight]

    class Late(PipelineHealthAgent):
        name = "late"

        def run(self, payload, run_id, llm, spec, config=None, db_path=None):
            seen["others"] = payload["other_insights"]
            return super().run(payload, run_id, llm, spec, config, db_path)

    other, late = Other(), Late()
    class Llm(FakeLLM):
        def with_structured_output(self, schema, include_raw=False, method=None):
            self.output = agent_output() if schema is HealthOutput else self.output
            return super().with_structured_output(schema, include_raw, method)
    result = graph.run(db_path=db_file, model_factory=lambda spec: Llm(), registry={"late": late, "other": other})
    assert result["status"] == "completed" and result["errors"] == []
    assert [(o["agent"], o["req_id"], o["bottlenecks"][0]["stage"]) for o in seen["others"]] == [("other", "REQ-0001", "Screen")]
    rows = sqlite3.connect(db_file).execute("SELECT agent FROM agent_insights ORDER BY id").fetchall()
    assert sorted(r[0] for r in rows) == ["late", "other"] and result["insights_stored"] == 2  # stored once, after both


def test_pipeline_health_alone_still_runs_through_the_registry(db_file):
    make_world(db_file)
    llm = FakeLLM(agent_output())
    llm.tool_script = [[{"name": "assess_fulfillment_risk", "args": {}}], []]
    result = graph.run(db_path=db_file, only=["pipeline_health"], model_factory=lambda spec: llm, registry=discover())
    assert result["status"] == "completed" and result["insights_stored"] == 1 and result["skipped_not_implemented"] == []
    rec = json.loads(json.dumps(sqlite3.connect(db_file).execute("SELECT recommendation FROM agent_insights").fetchone()[0]))
    assert rec.startswith("0% risk of missing target close.") and len(rec) <= 200
