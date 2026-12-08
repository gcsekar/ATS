import json
import sqlite3

from common import db
from orchestrator import graph
from orchestrator.registry import discover
from rejection_pattern.agent import RejectionPatternAgent
from common.reasons import RejectReasons
from rejection_pattern.history import analyze, similar_requisitions
from tests.conftest import FakeLLM
from tests.test_sourcing import add_history, drop_fixture_history

REQ = {"title": "Backend Engineer", "role_family": "Engineering", "level": "Senior (L4–L5)"}


def test_notes_are_coded_with_the_reject_reason_table_unless_a_code_was_chosen(db_file):
    r = RejectReasons.load(db.connect_ro(db_file))
    assert r.resolve(None, "Rejected at Core L1. Weak system design.")[0] == "TECH-DESIGN"
    assert r.resolve(None, "Offer rejected. The candidate accepted a counter-offer from the current employer.")[0] == "OFR-COUNTER"
    assert r.resolve(None, "The job description was vague or unrealistic")[0] == "TECH-JD"
    assert r.resolve(None, "Rejected at Soft Skills. Weak interpersonal skills.")[0] == "SOFT-COLLAB"
    assert r.resolve(None, "???") == (None, "Unclassified") and r.resolve(None, None) == (None, "Unclassified")
    assert r.resolve("SRC-CHANNEL", "Weak system design.") == ("SRC-CHANNEL", "Sourced from a poor-fit channel")  # the chosen code wins over the note
    assert r.resolve("NOPE", "Weak system design.")[0] == "TECH-DESIGN"                                          # an unknown code is ignored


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
    top = h["reasons_for_rejection"][0]
    assert (top["code"], top["share_pct"]) == ("TECH-JD", 100.0) and "reason" not in top
    screen = h["stages_by_rejection_rate"][0]
    assert (screen["stage"], screen["reached"], screen["rejected"], screen["rejected_pct"]) == ("Screen", 8, 4, 50.0)
    assert screen["rejected_pct_when_sla_missed"] == 100.0 and screen["rejected_pct_when_on_time"] == 0.0
    assert not any("channel" in k for k in h)  # channels are the Sourcing agent's subject: no channel statistics, so no channel advice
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
    s = RejectionPatternAgent.rejection_summary(req, RejectReasons.load(conn))
    assert (s["candidates"], s["rejected"], s["by_stage"]) == (2, 1, {"Screen": 1})
    assert s["rejections"][0]["candidate_id"] == "CAND-0002"
    assert "by_channel" not in s and "source_channel" not in s["rejections"][0]


def test_a_stored_code_is_used_in_the_history_and_in_the_payload(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_history(c, 2)
    c.execute("UPDATE rejections SET reason_cd = 'SRC-CHANNEL' WHERE candidate_id < 1000000 AND reason_code LIKE 'Rejected at Screen%' AND candidate_id IN (SELECT id FROM candidates WHERE req_id = 100)")
    c.execute("UPDATE rejections SET reason_cd = 'TECH-DEPTH' WHERE candidate_id = 2")  # the active requisition's rejected candidate
    c.commit()
    conn = db.connect_ro(db_file)
    rows, _ = similar_requisitions(conn, REQ)
    codes = {r["code"]: r["count"] for r in analyze(conn, rows, REQ)["reasons_for_rejection"]}
    assert codes == {"SRC-CHANNEL": 1, "TECH-JD": 1}  # the stored code beats what the note would match
    from orchestrator.payload import build_master_payload
    cand = [x for x in build_master_payload(conn, "r")["requisitions"][0]["candidates"] if x["candidate_id"] == "CAND-0002"][0]
    assert cand["rejection"]["reason_cd"] == "TECH-DEPTH" and "reason_label" not in cand["rejection"]


def test_the_model_gets_a_glossary_of_only_the_codes_in_its_data(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_history(c, 2)  # the history's rejections are all TECH-JD; the active requisition's rejected candidate has no pattern match
    c.commit()
    c.close()
    llm = FakeLLM()
    graph.run(db_path=db_file, only=["rejection_pattern"], model_factory=lambda spec: llm, registry=discover())
    sent = json.loads(llm.calls[0][1].content.split("\n", 1)[1])
    assert sent["reason_code_glossary"] == {"TECH-JD": {"description": "Vague or unrealistic job description led to a mismatched profile", "group": "Job description"}}
    assert sent["active_rejections"]["by_reason"] == {"UNCODED": 1}  # not in the glossary: it is not a code


def test_the_rejection_agent_is_given_no_channel_data_and_its_prompt_hands_channels_to_sourcing(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_history(c, 3)
    c.commit()
    c.close()
    llm = FakeLLM()
    graph.run(db_path=db_file, only=["rejection_pattern"], model_factory=lambda spec: llm, registry=discover())
    data = llm.calls[0][1].content
    for key in ("sourcing_channels", "channel_fit", "best_channels", "highest_rejection_channels", "by_channel", "accepted_pct_by_channel"):
        assert key not in data
    prompt = llm.calls[0][0].content
    assert "Sourcing agent owns sourcing channels" in prompt and "Do NOT recommend adding, dropping or changing sourcing channels" in prompt
    assert '"sourcing_channel"' not in prompt  # not one of its bottleneck causes
