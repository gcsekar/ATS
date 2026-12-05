import json
import sqlite3

from common import db
from orchestrator import graph
from orchestrator.registry import discover
from rejection_pattern.agent import RejectionPatternAgent
from rejection_pattern.history import analyze, categorize, similar_requisitions
from tests.conftest import FakeLLM
from tests.test_sourcing import add_history, drop_fixture_history

REQ = {"title": "Backend Engineer", "role_family": "Engineering", "level": "Senior (L4–L5)"}


def test_categorize_reasons():
    assert categorize("Rejected at Core L1. Weak system design.") == "Technical skills"
    assert categorize("Offer rejected. The candidate accepted a counter-offer from the current employer.") == "Accepted a counter-offer"
    assert categorize("The job description was vague or unrealistic") == "Job description unclear"
    assert categorize("Rejected at Soft Skills. Weak interpersonal skills.") == "Soft skills"
    assert categorize("???") == "Unclassified" and categorize(None) == "Unclassified"


def test_uses_the_most_recent_100_similar_requisitions(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_history(c, 120)
    c.commit()
    rows, match = similar_requisitions(db.connect_ro(db_file), REQ)
    assert len(rows) == 100 and match["same_title"] == 100
    assert [r["id"] for r in rows][:2] == [219, 218]  # most recent first


def test_history_analysis_of_rejections(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_history(c, 4)   # per requisition: one candidate rejected at Screen (job description, SLA missed), one accepted
    c.commit()
    conn = db.connect_ro(db_file)
    rows, _ = similar_requisitions(conn, REQ)
    h = analyze(conn, rows, REQ)
    assert (h["requisitions"], h["candidates"], h["rejected_candidates"], h["rejected_pct_of_candidates"]) == (4, 8, 4, 50.0)
    assert h["reasons_for_rejection"][0]["reason"] == "Job description unclear" and h["reasons_for_rejection"][0]["share_pct"] == 100.0
    screen = h["stages_by_rejection_rate"][0]
    assert (screen["stage"], screen["reached"], screen["rejected"], screen["rejected_pct"]) == ("Screen", 8, 4, 50.0)
    assert screen["rejected_pct_when_sla_missed"] == 100.0 and screen["rejected_pct_when_on_time"] == 0.0
    dice = h["channels"][0]
    assert (dice["channel"], dice["candidates"], dice["accepted_pct"], dice["suits_this_requisition"]) == ("Dice", 8, 50.0, True)
    assert h["best_channels_for_this_requisition"] == []  # fewer than 10 candidates: too small to rank
    assert "Smith" not in json.dumps(h)


def test_agent_sends_active_rejections_and_history_and_stores_one_insight_per_requisition(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_history(c, 3)
    c.commit()
    c.close()
    assert discover()["rejection_pattern"].implemented
    llm = FakeLLM()
    result = graph.run(db_path=db_file, only=["rejection_pattern"], model_factory=lambda spec: llm, registry=discover())
    assert result["status"] == "completed" and result["insights_stored"] == 1  # REQ-0001
    sent = json.dumps([m.content for call in llm.calls for m in call])
    assert "active_rejections" in sent and "history_benchmark" in sent and "reasons_for_rejection" in sent and "REQ-0001" in sent and "Smith" not in sent
    row = sqlite3.connect(db_file).execute("SELECT agent, extensions FROM agent_insights").fetchone()
    ext = json.loads(row[1])
    assert row[0] == "rejection_pattern" and ext["req_id"] == "REQ-0001" and ext["history"]["requisitions"] == 3


def test_rejection_summary_of_the_active_requisition(db_file):
    conn = db.connect_ro(db_file)
    from orchestrator.payload import build_master_payload
    req = build_master_payload(conn, "r")["requisitions"][0]
    s = RejectionPatternAgent.rejection_summary(req)
    assert (s["candidates"], s["rejected"], s["by_stage"]) == (2, 1, {"Screen": 1})
    assert s["rejections"][0]["candidate_id"] == "CAND-0002" and s["by_channel"]["Dice"] == {"candidates": 2, "rejected": 1}
