import json
import sqlite3
from datetime import datetime, timedelta, timezone

from common import db
from orchestrator import graph
from orchestrator.registry import discover
from sourcing.history import analyze, similar_requisitions
from tests.conftest import FakeLLM

BASE = datetime(2025, 1, 1, tzinfo=timezone.utc)


def iso(d):
    return d.isoformat().replace("+00:00", "Z")


def drop_fixture_history(c):
    """The shared fixture has one historical requisition; these tests control their own history."""
    c.execute("DELETE FROM stage_events WHERE candidate_id = 3")
    c.execute("DELETE FROM candidates WHERE id = 3")
    c.execute("DELETE FROM requisitions WHERE id = 3")


def add_history(c, n, title="Backend Engineer", family="Engineering", level="Senior (L4–L5)", jd="Low", start=100):
    """n historical requisitions, each with 2 candidates: one rejected at Screen after missing the SLA, one accepted."""
    for i in range(n):
        rid = start + i
        opened = iso(BASE + timedelta(days=rid))
        c.execute("INSERT INTO requisitions (id, title, skill_desc, role_family, level, opened_at, status, target_close_days, num_roles, jd_quality, is_history) VALUES (?,?,?,?,?,?,?,?,?,?,1)",
                  (rid, title, "x", family, level, opened, "Fulfilled", 30, 1, jd))
        for k, (ch, outcome) in enumerate([("Dice", "Rejected"), ("Dice", "Approved")]):
            cid = rid * 10 + k
            c.execute("INSERT INTO candidates (id, req_id, source_channel, name, skill_desc, applied_at, data_quality) VALUES (?,?,?,?,?,?,?)", (cid, rid, ch, f"Pat{cid} Smith{cid}", "x", opened, "Low" if k == 0 else "High"))
            if outcome == "Rejected":
                c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at, exited_at, outcome, feedback, baseline_sla_days, current_sla_days, sla_delay_days) VALUES (?,?,?,?,?,?,?,?,?)",
                          (cid, "Screen", opened, opened, "Rejected", f"Missed the 3-day SLA: interviewer availability: panel on leave. Pat{cid} Smith{cid} weak.", 3, 5, 2))
                c.execute("INSERT INTO rejections (candidate_id, stage, reason_code, rejected_at) VALUES (?,?,?,?)", (cid, "Screen", f"Rejected at Screen. Vague job description; Pat{cid} Smith{cid}.", opened))
            else:
                c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at, exited_at, outcome, feedback, baseline_sla_days, current_sla_days, sla_delay_days) VALUES (?,?,?,?,?,?,?,?,?)",
                          (cid, "Screen", opened, opened, "Approved", "Good.", 3, 2, 0))
                c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at) VALUES (?,?,?)", (cid, "Offer Accepted", opened))


def test_similar_requisitions_are_the_most_recent_50_for_the_same_role(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_history(c, 60)                                                     # same title, ids 100..159
    add_history(c, 5, title="Backend Developer", start=300)                # related (shares "backend")
    add_history(c, 5, title="Product Manager", family="Non-Engineering", start=400)  # other family: never similar
    c.commit()
    conn = db.connect_ro(db_file)
    req = {"title": "backend engineer", "role_family": "Engineering", "level": "Senior (L4–L5)"}
    rows, match = similar_requisitions(conn, req)
    assert match == {"same_title": 50, "related": 0} and len(rows) == 50
    assert [r["id"] for r in rows] == list(range(159, 109, -1))           # most recent first
    rows, match = similar_requisitions(conn, {**req, "title": "Backend Developer"})
    assert match == {"same_title": 5, "related": 45} and rows[0]["title"] == "Backend Developer"
    assert all(r["role_family"] == "Engineering" for r in rows)
    assert similar_requisitions(conn, {**req, "title": "Mobile Engineer", "level": "Director / VP"})[0] == []  # nothing related


def test_history_analytics(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_history(c, 4)
    c.commit()
    conn = db.connect_ro(db_file)
    rows, _ = similar_requisitions(conn, {"title": "Backend Engineer", "role_family": "Engineering", "level": "Senior (L4–L5)"})
    h = analyze(conn, rows, {})
    assert (h["requisitions"], h["candidates"], h["fulfilled_pct"], h["accepted_pct_of_candidates"], h["rejected_pct_of_candidates"]) == (4, 8, 100.0, 50.0, 50.0)
    screen = h["by_stage_worst_first"][0]
    assert (screen["stage"], screen["closed"], screen["delayed_pct"], screen["avg_delay_days_when_delayed"], screen["rejected_pct"]) == ("Screen", 8, 50.0, 2.0, 50.0)
    assert h["top_sla_delay_reasons"] == [{"reason": "interviewer availability", "count": 4}]
    assert h["top_rejection_reasons"][0]["count"] == 4 and "Smith" not in json.dumps(h)  # no surnames
    assert {r["profile_quality"]: r["accepted_pct"] for r in h["by_candidate_profile_quality"]} == {"Low": 0.0, "High": 100.0}
    assert h["by_requisition_jd_quality"][0]["jd_quality"] == "Low"


def test_sourcing_agent_gives_one_insight_per_active_requisition_with_history(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_history(c, 3)
    c.execute("INSERT INTO requisitions (id, title, skill_desc, role_family, level, status, target_close_days, num_roles, jd_quality, is_history) VALUES (9, 'Backend Engineer', 'Vague JD', 'Engineering', 'Senior (L4–L5)', 'New', 30, 1, 'Low', 0)")
    c.commit()
    c.close()
    assert discover()["sourcing"].implemented
    llm = FakeLLM()
    result = graph.run(db_path=db_file, only=["sourcing"], model_factory=lambda spec: llm, registry=discover())
    assert result["status"] == "completed" and result["insights_stored"] == 2  # REQ-0001 and REQ-0009; not the history ones
    sent = json.dumps([m.content for call in llm.calls for m in call])
    assert "history_benchmark" in sent and "interviewer availability" in sent and "REQ-0009" in sent and "Smith" not in sent
    rows = sqlite3.connect(db_file).execute("SELECT agent, extensions FROM agent_insights ORDER BY id").fetchall()
    assert {r[0] for r in rows} == {"sourcing"}
    ext = [json.loads(r[1]) for r in rows]
    assert {e["req_id"] for e in ext} == {"REQ-0001", "REQ-0009"}
    assert all(e["history"] == {"requisitions": 3, "same_title": 3, "related": 0} for e in ext)


def test_sourcing_agent_keeps_good_insights_when_one_requisition_fails(db_file):
    c = sqlite3.connect(db_file)
    c.execute("INSERT INTO requisitions (id, title, skill_desc, role_family, level, status, target_close_days, num_roles, is_history) VALUES (9, 'Backend Engineer', 'JD', 'Engineering', 'Senior (L4–L5)', 'New', 30, 1, 0)")
    c.commit()
    c.close()

    class Flaky(FakeLLM):
        n = 0

        def with_structured_output(self, schema, include_raw=False, method=None):
            Flaky.n += 1
            if Flaky.n == 2:
                raise RuntimeError("model down")
            return super().with_structured_output(schema, include_raw, method)

    result = graph.run(db_path=db_file, only=["sourcing"], model_factory=lambda spec: Flaky(), registry=discover())
    assert result["status"] == "partial" and result["insights_stored"] == 1
    assert "REQ-0009: RuntimeError: model down" in result["errors"][0]["error"]


def test_default_database_path_reaches_the_agent(db_file, monkeypatch):
    """Running without --db (db_path=None) must still give agents the database path."""
    monkeypatch.setenv("ATS_DB_PATH", str(db_file))
    result = graph.run(db_path=None, only=["sourcing"], model_factory=lambda spec: FakeLLM(), registry=discover())
    assert result["errors"] == [] and result["insights_stored"] == 1


def test_sourcing_agent_uses_reject_reason_codes_and_a_glossary_of_the_codes_present(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_history(c, 3)
    c.commit()
    c.close()
    llm = FakeLLM()
    graph.run(db_path=db_file, only=["sourcing"], model_factory=lambda spec: llm, registry=discover())
    sent = json.loads(llm.calls[0][1].content.split("\n", 1)[1])
    assert sent["history_benchmark"]["top_rejection_reasons"] == [{"code": "TECH-JD", "count": 3}]
    assert sent["reason_code_glossary"] == {"TECH-JD": {"description": "Vague or unrealistic job description led to a mismatched profile", "group": "Job description"}}


def test_sourcing_output_has_a_section_per_candidate_and_they_are_kept(db_file):
    """The prompt asks for recommendations per candidate (id, candidate_recommendation, evidence); the output format must allow it, so the model
    is made to return it, and the sections are stored with the insight."""
    from langchain_core.messages import AIMessage

    from common.schema import Alternative, EvidenceItem
    from sourcing.agent import CandidateRecommendation, SourcingOutput, SourcingRecommendation

    ev = lambda ref, v=None, text=None: EvidenceItem(type="stat" if v is not None else "note", ref=ref, value=v, score=None, candidate_ids=None, text=text)
    answer = SourcingOutput(
        recommendation=SourcingRecommendation(summary="Fix the screening backlog.", recommendations=[
            CandidateRecommendation(id="CAND-0002", candidate_recommendation="Close the offer.", evidence=[ev("active.by_stage.Screen.delayed_pct", 50.0)]),
            CandidateRecommendation(id="CAND-0001", candidate_recommendation="Chase feedback.", evidence=[ev("CAND-0001", text="Good fit.")])]),
        confidence=0.8, alternative=Alternative(description="Do nothing.", tradeoff="Free."),
        evidence=[ev("history.by_stage.Screen.delayed_pct", 40.0)], extensions_json='{"bottlenecks": []}')
    seen = {}

    class Fake(FakeLLM):
        def with_structured_output(self, schema, include_raw=False, method=None):
            seen.setdefault("schema", schema.__name__)  # the first call is the agent's; the run-level judge calls later
            outer = self

            class R:
                def invoke(self, messages, config=None):
                    outer.calls.append(messages)
                    return {"raw": AIMessage(content="", usage_metadata={"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}),
                            "parsed": answer if schema is SourcingOutput else None}
            return R() if schema is SourcingOutput else super().with_structured_output(schema, include_raw, method)

    result = graph.run(db_path=db_file, only=["sourcing"], model_factory=lambda spec: Fake(), registry=discover())
    assert seen["schema"] == "SourcingOutput" and result["insights_stored"] == 1
    row = sqlite3.connect(db_file).execute("SELECT recommendation, evidence, extensions FROM agent_insights WHERE agent = 'sourcing'").fetchone()
    ext = json.loads(row[2])
    # the candidate sections are inside the one recommendation that is shown and judged
    assert row[0] == "Fix the screening backlog.\n\nBy candidate:\n- CAND-0002: Close the offer.\n- CAND-0001: Chase feedback."
    assert [c["id"] for c in ext["candidate_recommendations"]] == ["CAND-0002", "CAND-0001"]
    assert ext["candidate_recommendations"][0]["candidate_recommendation"] == "Close the offer." and ext["candidate_recommendations"][0]["evidence"][0]["value"] == 50.0
    assert ext["bottlenecks"] == []                                   # extensions_json is still honoured
    assert len(json.loads(row[1])) == 3                               # requisition-level evidence plus both candidates' evidence


def test_the_sourcing_prompt_keeps_to_channels_and_speed_and_leaves_rejections_to_the_rejection_agent():
    from sourcing.agent import PROMPT

    assert "Rejection Reason agent owns why candidates are rejected" in PROMPT and "Do NOT recommend changes to the job description" in PROMPT
    assert '"job_description"' not in PROMPT and '"candidate_profile"' not in PROMPT  # not its bottleneck causes


def test_interviewer_availability_reaches_the_payload_and_the_sourcing_agent(db_file):
    """KAN-38: interviewers (ids and types, no names) with their unavailable windows and the US holidays go into the master payload; the Sourcing
    agent is told how many interviewers of the requisition's type can interview on each coming working day."""
    from orchestrator.payload import build_master_payload
    from sourcing.availability import summarize

    c = sqlite3.connect(db_file)
    c.execute("INSERT INTO interviewers (id, name, interview_type) VALUES (1, 'Dana Whitfield', 'Engineering'), (2, 'Lee Park', 'Engineering'), (3, 'Sam Ortiz', 'Non-Engineering')")
    # Monday 2026-12-21 is 'today'; Dana is away Tue 22 - Wed 23 (whole days), Lee only Tue morning
    c.execute("INSERT INTO interviewer_unavailability (interviewer_id, unavailable_from, unavailable_to) VALUES (1, '2026-12-22T00:00', '2026-12-24T00:00'), (2, '2026-12-22T08:00', '2026-12-22T11:00')")
    c.execute("INSERT OR IGNORE INTO us_holidays (date, name) VALUES ('2026-12-25', 'Christmas Day')")
    c.commit()
    c.close()
    now = datetime(2026, 12, 21, 12, 0, tzinfo=timezone.utc)
    payload = build_master_payload(db.connect_ro(db_file), "r", now)
    iv = payload["interviewers"]
    assert [i["id"] for i in iv["interviewers"]] == ["INT-0001", "INT-0002", "INT-0003"] and "Dana" not in json.dumps(iv)  # no names
    assert iv["holidays"] == [{"date": "2026-12-25", "name": "Christmas Day"}]
    assert iv["interviewers"][0]["unavailable"] == [{"from": "2026-12-22T00:00", "to": "2026-12-24T00:00"}]

    s = summarize(iv, "Engineering", now)
    by = {d["date"]: d["available"] for d in s["available_per_working_day"]}
    assert s["interviewers_of_this_type"] == 2
    assert (by["2026-12-22"], by["2026-12-23"], by["2026-12-24"]) == (1, 1, 2)  # Dana is out; Lee's morning-only window does not cover the business day
    assert "2026-12-25" not in by and "2026-12-26" not in by and "2026-12-27" not in by  # the holiday and the weekend are not working days
    assert len(by) == 10 and s["fewest_available"] == 1 and s["working_days_with_nobody"] == 0
    assert s["holidays_in_the_period"] == ["2026-12-25"] and len(s["unavailable_windows_coming_up"]) == 2

    add_history(sqlite3.connect(db_file), 0)
    llm = FakeLLM()
    graph.run(db_path=db_file, only=["sourcing"], model_factory=lambda spec: llm, registry=discover())
    sent = json.loads(llm.calls[0][1].content.split("\n", 1)[1])
    assert sent["interviewer_availability"]["interview_type"] == "Engineering" and sent["interviewer_availability"]["interviewers_of_this_type"] == 2
    assert "Dana" not in llm.calls[0][1].content
