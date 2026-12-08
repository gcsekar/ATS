import json
import sqlite3
from datetime import datetime, timezone

from common import db
from common.interviewers import FMT, earliest_slot, interview_type_for, load_holidays, load_pool, pacific_now
from orchestrator import graph
from orchestrator.payload import build_master_payload
from orchestrator.registry import discover
from panel_load.agent import PanelLoadAgent
from panel_load.tools import PanelTools
from tests.conftest import FakeLLM

# Monday 2026-12-07, 10:00 AM Pacific
NOW = datetime(2026, 12, 7, 18, 0, tzinfo=timezone.utc)


def test_which_interviewer_type_each_step_needs():
    E, N = "Engineering", "Non-Engineering"
    assert [interview_type_for(E, s) for s in ("Core Skill Interview [L1]", "Core Skill Interview [L2]")] == [E, E]
    assert [interview_type_for(E, s) for s in ("Level 1 Screening (TA)", "Leadership / Soft skills")] == [N, N]
    assert [interview_type_for(N, s) for s in ("Level 1 Screening (TA)", "Core Skill Interview [L1]", "Core Skill Interview [L2]", "Leadership / Soft skills")] == [N, N, N, N]
    for s in ("Profile Received", "Offer Extended", "Offer Accepted [Candidate]", "Core L1 Rejection", None):
        assert (interview_type_for(E, s), interview_type_for(N, s)) == (None, None)


def test_pacific_time_and_the_next_free_slot_skip_weekends_holidays_windows_and_bookings():
    assert pacific_now(NOW) == datetime(2026, 12, 7, 10, 0)
    free = {"id": "INT-0001", "busy": []}
    assert earliest_slot(free, datetime(2026, 12, 7, 10, 0), set()) == (datetime(2026, 12, 7, 10, 0), datetime(2026, 12, 7, 11, 0))
    assert earliest_slot(free, datetime(2026, 12, 7, 10, 10), set())[0] == datetime(2026, 12, 7, 10, 30)     # rounded up to the half hour
    assert earliest_slot(free, datetime(2026, 12, 7, 16, 30), set())[0] == datetime(2026, 12, 8, 8, 0)       # an hour no longer fits today
    assert earliest_slot(free, datetime(2026, 12, 4, 7, 0), set())[0] == datetime(2026, 12, 4, 8, 0)        # before the working day starts
    # Christmas (Fri) and the weekend are skipped: the next working day is Monday Dec 28
    assert earliest_slot(free, datetime(2026, 12, 25, 9, 0), {"2026-12-25"})[0] == datetime(2026, 12, 28, 8, 0)
    assert earliest_slot(free, datetime(2026, 12, 25, 9, 0), set())[0] == datetime(2026, 12, 25, 9, 0)       # a plain Friday if it were not a holiday
    busy = {"id": "INT-0002", "busy": [(datetime(2026, 12, 7, 10, 0), datetime(2026, 12, 7, 12, 0)), (datetime(2026, 12, 7, 12, 30), datetime(2026, 12, 7, 17, 0))]}
    assert earliest_slot(busy, datetime(2026, 12, 7, 10, 0), set())[0] == datetime(2026, 12, 8, 8, 0)       # the 12:00-12:30 gap is too short for an hour


def make_world(db_file):
    """Engineering requisition 1 with two at-risk candidates, interviewers of both types and a booking. The flow has three steps."""
    c = sqlite3.connect(db_file)
    c.execute("DELETE FROM stage_events"); c.execute("DELETE FROM rejections"); c.execute("DELETE FROM sla_steps")
    c.execute("DELETE FROM candidates WHERE id = 3"); c.execute("DELETE FROM requisitions WHERE id IN (2, 3)")
    c.executescript("""
      INSERT INTO sla_steps (id, parent_id, position, name, sla_days) VALUES (1, NULL, 0, 'Level 1 Screening (TA)', 2), (2, NULL, 1, 'Core Skill Interview [L1]', 3), (3, NULL, 2, 'Offer Extended', 3);
      INSERT INTO stage_events (candidate_id, stage, entered_at, feedback) VALUES
        (1, 'Core Skill Interview [L1]', '2026-12-05T18:00:00.000Z', 'Waiting for the panel to confirm a date.'),
        (2, 'Level 1 Screening (TA)', '2026-12-03T18:00:00.000Z', 'Screening not scheduled yet.');
      INSERT INTO interviewers (id, name, interview_type) VALUES (1, 'Eve Eng', 'Engineering'), (2, 'Ed Eng', 'Engineering'), (3, 'Nia Non', 'Non-Engineering');
      INSERT INTO interviewer_unavailability (interviewer_id, unavailable_from, unavailable_to) VALUES (1, '2026-12-07T00:00', '2026-12-10T00:00');
      INSERT INTO interviews (candidate_id, stage, interviewer_id, interviewer_name, interview_type, starts_at, ends_at) VALUES
        (2, 'Level 1 Screening (TA)', 2, 'Ed Eng', 'Engineering', '2026-12-07T08:00', '2026-12-07T17:00'),
        (2, 'Core Skill Interview [L1]', 2, 'Ed Eng', 'Engineering', '2026-12-08T08:00', '2026-12-08T12:00');
    """)
    c.commit()
    c.close()


def payload_of(db_file):
    return build_master_payload(db.connect_ro(db_file), "r", NOW)


def test_at_risk_candidates_are_found_with_their_sla_days_and_the_interview_they_need(db_file):
    make_world(db_file)
    p = payload_of(db_file)
    conn = db.connect_ro(db_file)
    risky = PanelLoadAgent.at_risk(p["requisitions"][0], p["sla_flow"], conn, pacific_now(NOW))
    assert [c["candidate_id"] for c in risky] == ["CAND-0002", "CAND-0001"]  # most overdue first
    b, a = risky
    assert (b["status"], b["days_remaining"], b["current_stage"], b["next_stage"]) == ("missed", -2.0, "Level 1 Screening (TA)", "Core Skill Interview [L1]")
    assert (b["interview_needed_now"], b["interview_needed_next"]) == ("Non-Engineering", "Engineering")
    assert b["interview_booked_for_current_step"] == {"interviewer": "INT-0002", "start": "2026-12-07T08:00", "end": "2026-12-07T17:00"}
    assert (a["status"], a["days_remaining"], a["sla_deadline"]) == ("at_risk", 1.0, "2026-12-08T10:00")  # 3 days from Sat 10:00 Pacific
    assert (a["interview_needed_now"], a["interview_needed_next"]) == ("Engineering", None)              # the next step, Offer Extended, needs nobody
    assert "Waiting for the panel" in a["latest_note"] and "Eve" not in json.dumps(risky)


def test_the_tool_finds_the_next_best_interviewers_against_the_sla_deadline(db_file):
    make_world(db_file)
    p = payload_of(db_file)
    conn = db.connect_ro(db_file)
    req = p["requisitions"][0]
    risky = PanelLoadAgent.at_risk(req, p["sla_flow"], conn, pacific_now(NOW))
    tools = PanelTools(conn, req["role_family"], risky, pacific_now(NOW))

    # CAND-0001 (Engineering interviewer for its current step), deadline Tue 10:00: Eve is away until Thu, Ed is booked until Tue 12:00
    r = tools.find_available_interviewers("CAND-0001", "current")
    assert (r["interview_type_needed"], r["interviewers_of_type"], r["sla_days_remaining_in_current_step"]) == ("Engineering", 2, 1.0)
    assert r["earliest_slot"] == {"interviewer": "INT-0002", "start": "2026-12-08T12:00", "end": "2026-12-08T13:00", "days_from_now": 1.1, "before_sla_deadline": False}
    assert r["interviewers_free_before_deadline"] == 0
    assert r["next_best"] == [{"interviewer": "INT-0001", "start": "2026-12-10T08:00", "end": "2026-12-10T09:00", "days_from_now": 2.9}]
    # CAND-0001's next step needs nobody
    assert tools.find_available_interviewers("CAND-0001", "next")["interviewer_needed"] is False
    # CAND-0002 is already overdue: a Non-Engineering interviewer is free now, but that is after the missed deadline
    r = tools.find_available_interviewers("CAND-0002", "current")
    assert (r["interview_type_needed"], r["earliest_slot"]["interviewer"], r["earliest_slot"]["start"], r["earliest_slot"]["before_sla_deadline"]) == ("Non-Engineering", "INT-0003", "2026-12-07T10:00", False)
    assert r["interviewers_free_before_deadline"] == 0 and r["sla_days_remaining_in_current_step"] == -2.0
    assert tools.find_available_interviewers("CAND-0002", "next")["interview_type_needed"] == "Engineering"
    assert "error" in tools.find_available_interviewers("CAND-9999", "current")
    # no interviewers of the type at all
    c = sqlite3.connect(db_file); c.execute("DELETE FROM interviewers WHERE interview_type = 'Non-Engineering'"); c.commit(); c.close()
    gone = PanelTools(db.connect_ro(db_file), req["role_family"], risky, pacific_now(NOW)).find_available_interviewers("CAND-0002", "current")
    assert (gone["interviewers_of_type"], gone["earliest_slot"]) == (0, None) and "no Non-Engineering interviewers" in gone["note"]


def run_agent(db_file, llm):
    return PanelLoadAgent().run(payload_of(db_file), "run-1", llm, __import__("common.tiers", fromlist=["ModelSpec"]).ModelSpec(provider="x", model_id="m"), db_path=db_file)


def test_the_model_calls_the_tool_and_its_results_and_usage_reach_the_final_answer(db_file):
    make_world(db_file)
    llm = FakeLLM()
    llm.tool_script = [[{"name": "find_available_interviewers", "args": {"candidate_id": "CAND-0001", "step": "current"}},
                        {"name": "find_available_interviewers", "args": {"candidate_id": "CAND-0002", "step": "next"}}], []]
    insights = run_agent(db_file, llm)
    assert len(insights) == 1 and insights[0].extensions["req_id"] == "REQ-0001" and insights[0].extensions["at_risk_candidates"] == 2
    assert len(llm.tool_rounds) == 2                                       # one round of calls, then the model said it was done
    final = llm.calls[0][1].content                                         # the single structured call
    assert "Tool results from find_available_interviewers" in final and '"candidate_id":"CAND-0001"' in final and '"CAND-0002"' in final
    assert "did not call" not in final
    # the tool rounds' tokens are part of the insight's cost: 2 rounds x 30 in / 5 out, plus the final 100 in / 20 out
    c = insights[0].cost_of_insight
    assert (c.input_tokens, c.output_tokens) == (160, 30)
    data = json.loads(final.split("\n", 1)[1].split("\n\n")[0])
    assert [x["candidate_id"] for x in data["at_risk_candidates"]] == ["CAND-0002", "CAND-0001"] and "Eve" not in final and "Ed Eng" not in final  # ids, never names
    assert data["requisition"]["role_family"] == "Engineering" and data["at_risk_summary"] == {"missed": 1, "at_risk": 1}


def test_a_bad_tool_call_is_reported_to_the_model_and_does_not_stop_the_run(db_file):
    make_world(db_file)
    llm = FakeLLM()
    llm.tool_script = [[{"name": "find_available_interviewers", "args": {"candidate_id": "CAND-0001", "step": "sideways"}},
                        {"name": "find_available_interviewers", "args": {"candidate_id": "CAND-7777", "step": "current"}}], []]
    insights = run_agent(db_file, llm)
    assert len(insights) == 1
    assert "not one of the at-risk candidates" in llm.calls[0][1].content


def test_if_the_model_never_calls_the_tool_it_is_run_for_the_most_urgent_candidates(db_file):
    make_world(db_file)
    llm = FakeLLM()  # no tool script: the bound model answers without calling anything
    insights = run_agent(db_file, llm)
    assert len(insights) == 1
    final = llm.calls[0][1].content
    assert "did not call find_available_interviewers" in final
    assert final.count('"call":') == 2 and "CAND-0001" in final and "CAND-0002" in final


def test_no_at_risk_candidates_means_no_tool_call(db_file):
    make_world(db_file)
    c = sqlite3.connect(db_file)
    c.execute("UPDATE stage_events SET entered_at = '2026-12-07T17:00:00.000Z'")  # everyone has just entered their step
    c.commit(); c.close()
    llm = FakeLLM()
    insights = run_agent(db_file, llm)
    assert len(insights) == 1 and llm.tool_rounds == [] and "no at-risk candidates" in llm.calls[0][1].content


def test_the_orchestrator_runs_the_panel_load_agent_and_stores_its_insight(db_file):
    make_world(db_file)
    assert discover()["panel_load"].implemented
    llm = FakeLLM()
    result = graph.run(db_path=db_file, only=["panel_load"], model_factory=lambda spec: llm, registry=discover())
    assert result["status"] == "completed" and result["insights_stored"] == 1
    row = sqlite3.connect(db_file).execute("SELECT agent, extensions FROM agent_insights WHERE agent = 'panel_load'").fetchone()
    assert row[0] == "panel_load" and json.loads(row[1])["req_id"] == "REQ-0001"


def test_the_panel_load_prompt_owns_interviewers_and_leaves_the_rest():
    from panel_load.agent import PROMPT

    assert "Panel Load agent" in PROMPT and "find_available_interviewers" in PROMPT and "engineering manager" in PROMPT
    assert "Do NOT advise on those" in PROMPT and "panel_availability" in PROMPT
