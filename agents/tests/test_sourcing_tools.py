import json
import sqlite3
from datetime import datetime, timezone

from common import db
from common.tiers import ModelSpec
from orchestrator import graph
from orchestrator.payload import build_master_payload
from orchestrator.registry import discover
from sourcing.agent import SourcingAgent
from sourcing.metrics import channel_metrics, rank_for_requisition, wilson_low
from sourcing.tools import ChannelTools
from tests.conftest import FakeLLM

NOW = datetime(2026, 12, 7, 18, 0, tzinfo=timezone.utc)


def add_candidates(c, req_id, channel, total, reached_offer, accepted, start):
    """total candidates from a channel for a requisition: `reached_offer` of them reach the offer stage, `accepted` of those accept."""
    for i in range(total):
        cid = start + i
        c.execute("INSERT INTO candidates (id, req_id, source_channel, name, skill_desc) VALUES (?, ?, ?, ?, 'x')", (cid, req_id, channel, f"Pat{cid} Roe"))
        c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at, exited_at, outcome) VALUES (?, 'Profile Received', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'Approved')", (cid,))
        if i < reached_offer:
            c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at) VALUES (?, 'Offer Extended', '2026-01-03T00:00:00.000Z')", (cid,))
            if i < accepted:
                c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at) VALUES (?, 'Offer Accepted [Candidate]', '2026-01-04T00:00:00.000Z')", (cid,))
            elif i == accepted:  # one declined: still reached the offer stage
                c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at) VALUES (?, 'Offer Rejected [Candidate]', '2026-01-04T00:00:00.000Z')", (cid,))


def make_history(db_file):
    """Engineering history: Dice 10 of 20 reach an offer (5 accept), LinkedIn 6 of 10 (3 accept), Snagajob 9 of 12 (but it is a Non-Engineering channel).
    Non-Engineering history: Snagajob 8 of 10. The active requisition 1 is Engineering, Senior (L4-L5), with candidates from Dice."""
    c = sqlite3.connect(db_file)
    c.execute("DELETE FROM stage_events WHERE candidate_id = 3"); c.execute("DELETE FROM candidates WHERE id = 3"); c.execute("DELETE FROM requisitions WHERE id = 3")
    c.executescript("""
      INSERT INTO sourcing_channels (id, name, category, role_family, description) VALUES (2, 'LinkedIn', 'Platform', 'Both', ''), (3, 'Snagajob', 'Job Board', 'Non-Engineering', ''), (4, 'Wellfound', 'Platform', 'Engineering', '');
      INSERT INTO sourcing_channel_levels VALUES (4, 'Director / VP');
      INSERT INTO requisitions (id, title, skill_desc, role_family, level, status, target_close_days, num_roles, is_history) VALUES
        (50, 'Backend Engineer', 'x', 'Engineering', 'Senior (L4–L5)', 'Fulfilled', 30, 1, 1), (51, 'Backend Engineer', 'x', 'Engineering', 'Director / VP', 'Fulfilled', 30, 1, 1),
        (52, 'Recruiter', 'x', 'Non-Engineering', 'Senior (L4–L5)', 'Fulfilled', 30, 1, 1);
    """)
    add_candidates(c, 50, "Dice", 12, 6, 3, 1000)
    add_candidates(c, 51, "Dice", 8, 4, 2, 1100)
    add_candidates(c, 50, "LinkedIn", 10, 6, 3, 1200)
    add_candidates(c, 50, "Snagajob", 12, 9, 4, 1300)
    add_candidates(c, 52, "Snagajob", 10, 8, 5, 1400)
    c.execute("DELETE FROM candidates WHERE id IN (1, 2) AND 0")  # the fixture's two active candidates (both from Dice) stay
    c.commit()
    c.close()


def test_the_lower_bound_is_computed_in_code():
    assert wilson_low(10, 20) == 29.9 and wilson_low(6, 10) == 31.3 and wilson_low(0, 5) == 0.0 and wilson_low(0, 0) is None
    assert wilson_low(1, 1) == 20.7  # one success of one is not a reliable 100%


def test_success_rates_are_computed_by_channel_for_the_role_type(db_file):
    make_history(db_file)
    conn = db.connect_ro(db_file)
    m = channel_metrics(conn, "Engineering")
    assert (m["role_family"], m["historical_candidates"], m["overall_offer_rate_pct"]) == ("Engineering", 42, 59.5)  # 25 of 42 reached an offer
    by = {c["channel"]: c for c in m["channels"]}
    assert (by["Dice"]["candidates"], by["Dice"]["reached_offer"], by["Dice"]["offer_rate_pct"], by["Dice"]["accepted"], by["Dice"]["acceptance_pct"]) == (20, 10, 50.0, 5, 25.0)
    assert (by["LinkedIn"]["candidates"], by["LinkedIn"]["offer_rate_pct"], by["LinkedIn"]["offer_rate_low_pct"]) == (10, 60.0, 31.3)
    assert by["Snagajob"]["offer_rate_pct"] == 75.0 and by["Snagajob"]["category"] == "Job Board"
    assert by["LinkedIn"]["small_sample"] is False and by["Dice"]["offer_rate_low_pct"] == 29.9
    # the Non-Engineering history is a separate role type, and a level can narrow it down
    assert channel_metrics(conn, "Non-Engineering")["channels"][0]["candidates"] == 10
    assert [c["channel"] for c in channel_metrics(conn, "Engineering", "Director / VP")["channels"]] == ["Dice"]
    assert channel_metrics(conn, "Engineering", "Director / VP")["channels"][0]["candidates"] == 8
    # a candidate counts once even if they have several offer steps, and one who never reached an offer is not a success
    assert all(c["reached_offer"] <= c["candidates"] and c["accepted"] <= c["reached_offer"] for c in m["channels"])


def test_channels_are_ranked_for_the_requisition_by_suitability_then_success(db_file):
    make_history(db_file)
    conn = db.connect_ro(db_file)
    req = build_master_payload(conn, "r", NOW)["requisitions"][0]          # Engineering, Senior (L4-L5), candidates from Dice
    r = rank_for_requisition(conn, req, top_n=5)
    names = [c["channel"] for c in r["top_channels"]]
    assert names == ["LinkedIn", "Dice"]                                    # 31.3% lower bound beats 29.9%, although Dice has more candidates
    assert "Snagajob" not in names                                          # a Non-Engineering channel does not suit an Engineering requisition, however well it did
    assert "Wellfound" not in names and r["suitable_channels"] == 2         # Wellfound serves only Director / VP, not this level
    assert [c["rank"] for c in r["top_channels"]] == [1, 2]
    # at the Director / VP level Wellfound does suit, with no history for this role type: listed, but last
    req2 = {**req, "level": "Director / VP"}
    r2 = rank_for_requisition(conn, req2, top_n=10)
    assert [c["channel"] for c in r2["top_channels"]][-1] == "Wellfound" and r2["top_channels"][-1]["note"] == "no historical candidates for this role type"


def test_the_tools_have_the_requisition_and_the_database(db_file):
    make_history(db_file)
    conn = db.connect_ro(db_file)
    req = build_master_payload(conn, "r", NOW)["requisitions"][0]
    tools = ChannelTools(conn, req)
    out = json.loads([t for t in tools.as_tools() if t.name == "rank_channels_for_requisition"][0].invoke({"top_n": 1}))
    assert len(out["top_channels"]) == 1 and out["top_channels"][0]["channel"] == "LinkedIn"
    used = {c["channel"]: c for c in out["channels_used_by_this_requisition"]}
    assert used["Dice"]["suits_this_requisition"] is True and used["Dice"]["rank_among_suitable"] == 2 and used["Dice"]["candidates_in_this_requisition"] == 2
    rates = json.loads([t for t in tools.as_tools() if t.name == "compute_channel_success_rates"][0].invoke({"role_family": "Non-Engineering"}))
    assert rates["channels"][0]["channel"] == "Snagajob" and rates["channels"][0]["offer_rate_pct"] == 80.0
    assert [c[0] for c in tools.calls] == ["rank_channels_for_requisition", "compute_channel_success_rates"]


def run_agent(db_file, llm):
    payload = build_master_payload(db.connect_ro(db_file), "r", NOW)
    return SourcingAgent().run(payload, "run-1", llm, ModelSpec(provider="x", model_id="m"), db_path=db_file)


def test_the_model_calls_the_channel_tools_and_their_figures_reach_the_final_answer(db_file):
    make_history(db_file)
    llm = FakeLLM()
    llm.tool_script = [[{"name": "rank_channels_for_requisition", "args": {"top_n": 3}}, {"name": "compute_channel_success_rates", "args": {"role_family": "Engineering"}}], []]
    insights = run_agent(db_file, llm)
    assert len(insights) == 1
    final = llm.calls[0][1].content
    assert "Channel metrics from the historical data." in final and "do not compute success rates or rankings yourself" in final
    assert '"offer_rate_low_pct":31.3' in final and '"tool":"rank_channels_for_requisition"' in final and "did not call the tools" not in final
    # the tool rounds' tokens are in the cost: 2 rounds x 30 in / 5 out plus the final 100 / 20
    c = insights[0].cost_of_insight
    assert (c.input_tokens, c.output_tokens) == (160, 30)
    data = json.loads(final.split("\n", 1)[1].split("\n\n")[0])
    assert "top_channels" not in json.dumps(data["history_benchmark"])  # the model is no longer handed channel success figures to calculate from


def test_if_the_model_does_not_call_the_tools_they_are_run_for_it(db_file):
    make_history(db_file)
    llm = FakeLLM()  # no tool script
    insights = run_agent(db_file, llm)
    assert len(insights) == 1
    final = llm.calls[0][1].content
    assert "the model did not call the tools, so they were run for it" in final
    assert '"tool":"rank_channels_for_requisition"' in final and '"tool":"compute_channel_success_rates"' in final


def test_the_tool_loop_only_sees_a_short_summary_not_the_whole_data(db_file):
    make_history(db_file)
    llm = FakeLLM()
    run_agent(db_file, llm)
    first = llm.tool_rounds[0][1].content
    assert "REQ-0001" in first and "Dice" in first and len(first) < 600 and "history_benchmark" not in first  # the model decides to call the tools from this; the data goes to the final call only


def test_the_orchestrator_runs_sourcing_with_the_tools_and_the_prompt_asks_for_their_use(db_file):
    make_history(db_file)
    llm = FakeLLM()
    result = graph.run(db_path=db_file, only=["sourcing"], model_factory=lambda spec: llm, registry=discover())
    assert result["status"] == "completed" and result["insights_stored"] == 1
    from sourcing.agent import PROMPT
    assert "you do not compute success rates" in PROMPT and "progressed through to the offer stage" in PROMPT and "tool.rank_channels_for_requisition" in PROMPT
