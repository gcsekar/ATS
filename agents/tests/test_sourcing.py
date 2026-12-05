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
