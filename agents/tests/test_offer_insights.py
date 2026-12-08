import json
import sqlite3

from common import db
from orchestrator import graph
from orchestrator.payload import build_master_payload
from orchestrator.registry import discover
from offer_insights.agent import OfferInsightsAgent
from common.reasons import RejectReasons
from offer_insights.history import analyze, similar_requisitions
from tests.conftest import FakeLLM
from tests.test_sourcing import BASE, drop_fixture_history, iso
from datetime import timedelta

REQ = {"title": "Backend Engineer", "role_family": "Engineering", "level": "Senior (L4–L5)"}


def add_offers(c, n, start=100):
    """n historical requisitions, each with 4 offers: accepted (Dice), declined for compensation (Dice), declined for a counter-offer (Dice,
    offer SLA missed), and one still pending."""
    for i in range(n):
        rid = start + i
        t = iso(BASE + timedelta(days=rid))
        c.execute("INSERT INTO requisitions (id, title, skill_desc, role_family, level, opened_at, status, target_close_days, num_roles, jd_quality, is_history) VALUES (?,?,?,?,?,?,?,?,?,?,1)",
                  (rid, "Backend Engineer", "x", "Engineering", "Senior (L4–L5)", t, "Fulfilled", 30, 1, "High"))
        for k, kind in enumerate(["accepted", "comp", "counter", "pending"]):
            cid = rid * 10 + k
            c.execute("INSERT INTO candidates (id, req_id, source_channel, name, skill_desc, applied_at, data_quality) VALUES (?,?,?,?,?,?,?)", (cid, rid, "Dice", f"Pat{cid} Smith{cid}", "x", t, "High"))
            delay = 2 if kind == "counter" else 0
            closed = kind != "pending"
            c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at, exited_at, outcome, feedback, baseline_sla_days, current_sla_days, sla_delay_days) VALUES (?,?,?,?,?,?,?,?,?)",
                      (cid, "Offer Extended", t, t if closed else None, {"accepted": "Approved", "pending": None}.get(kind, "Rejected"), "Offer sent.", 3, 3 + delay if closed else None, delay if closed else None))
            if kind == "accepted":
                c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at) VALUES (?,?,?)", (cid, "Offer Accepted [Candidate]", t))
            elif kind != "pending":
                text = {"comp": f"Offer rejected. Pat{cid} Smith{cid} wanted a higher compensation package elsewhere.", "counter": "Offer rejected. The candidate accepted a counter-offer from the current employer."}[kind]
                c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at, exited_at, outcome, feedback) VALUES (?,?,?,?,?,?)", (cid, "Offer Rejected [Candidate]", t, t, "Rejected", text))
                c.execute("INSERT INTO rejections (candidate_id, stage, reason_code, rejected_at) VALUES (?,?,?,?)", (cid, "Offer Extended", text, t))


def test_offer_declines_are_coded_with_the_reject_reason_table(db_file):
    r = RejectReasons.load(db.connect_ro(db_file))
    code = lambda t: r.resolve(None, t)[0]
    assert code("The candidate accepted a counter-offer from the current employer.") == "OFR-COUNTER"
    assert code("declined for a higher compensation package") == "OFR-COMP"
    assert code("notice period and joining date could not be aligned") == "OFR-NOTICE"
    assert code("relocation or work-mode (remote/hybrid) constraints") == "OFR-RELOC"
    assert code("chose a competing offer with a stronger growth path") == "OFR-COMPETE"
    assert code("the role scope was smaller than expected") == "OFR-SCOPE"
    assert r.resolve(None, "no idea") == (None, "Unclassified")


def test_history_offer_analysis(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_offers(c, 5)
    c.commit()
    conn = db.connect_ro(db_file)
    rows, _ = similar_requisitions(conn, REQ)
    h = analyze(conn, rows, REQ)
    assert (h["offers_extended"], h["decided_offers"], h["pending_offers"], h["accepted"], h["declined"]) == (20, 15, 5, 5, 10)
    assert h["acceptance_pct_of_decided_offers"] == 33.3
    assert {r["code"]: r["count"] for r in h["decline_reasons"]} == {"OFR-COMP": 5, "OFR-COUNTER": 5}
    assert all("reason" not in r for r in h["decline_reasons"])  # the description is sent once, in the glossary, not repeated
    t = h["timing"]
    assert (t["offers_when_sla_missed"], t["acceptance_pct_when_offer_sla_missed"], t["acceptance_pct_when_offer_on_time"]) == (5, 0.0, 50.0)
    assert h["channels"][0]["channel"] == "Dice"
    assert [(b["channel"], b["decided_offers"], b["accepted_pct"]) for b in h["best_channels_by_acceptance"]] == [("Dice", 15, 33.3)]  # 15 decided offers is enough to rank it
    assert "Smith" not in json.dumps(h)


def test_a_channel_with_too_few_decided_offers_is_not_ranked(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_offers(c, 2)  # 6 decided offers
    c.commit()
    conn = db.connect_ro(db_file)
    rows, _ = similar_requisitions(conn, REQ)
    h = analyze(conn, rows, REQ)
    assert h["decided_offers"] == 6 and h["best_channels_by_acceptance"] == [] and h["channel_acceptance_spread_points"] is None


def test_active_offer_summary(db_file):
    c = sqlite3.connect(db_file)
    c.execute("INSERT INTO candidates (id, req_id, source_channel, name, skill_desc, data_quality) VALUES (10, 1, 'Dice', 'Cy Lee', 'x', 'High'), (11, 1, 'Dice', 'Di Roe', 'x', 'High'), (12, 1, 'Dice', 'Ed Fox', 'x', 'High')")
    ev = "INSERT INTO stage_events (candidate_id, stage, entered_at, exited_at, outcome, feedback, baseline_sla_days, current_sla_days, sla_delay_days) VALUES "
    c.execute(ev + "(10, 'Offer Extended', '2026-01-01T00:00:00.000Z', '2026-01-03T00:00:00.000Z', 'Approved', 'ok', 3, 2, 0), (11, 'Offer Extended', '2026-01-01T00:00:00.000Z', '2026-01-05T00:00:00.000Z', 'Rejected', 'ok', 3, 4, 1), (12, 'Offer Extended', '2026-01-01T00:00:00.000Z', NULL, NULL, 'ok', NULL, NULL, NULL)")
    c.execute("INSERT INTO stage_events (candidate_id, stage, entered_at) VALUES (10, 'Offer Accepted [Candidate]', '2026-01-03T00:00:00.000Z')")
    c.execute("INSERT INTO rejections (candidate_id, stage, reason_code, rejected_at) VALUES (11, 'Offer Extended', 'Offer rejected. Wanted higher compensation.', '2026-01-05T00:00:00.000Z')")
    c.commit()
    req = build_master_payload(db.connect_ro(db_file), "r")["requisitions"][0]
    s = OfferInsightsAgent.offer_summary(req, RejectReasons.load(db.connect_ro(db_file)))
    assert (s["offers_extended"], s["accepted"], s["declined"], s["pending"], s["acceptance_pct_of_decided"]) == (3, 1, 1, 1, 50.0)
    assert s["decline_reasons"] == {"OFR-COMP": 1} and s["declined_offers"][0]["code"] == "OFR-COMP" and s["pending_offers"][0]["candidate_id"] == "CAND-0012"
    assert s["by_channel"]["Dice"] == {"offers": 3, "accepted": 1}


def test_agent_stores_one_insight_per_active_requisition(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_offers(c, 3)
    c.commit()
    c.close()
    assert discover()["offer_insights"].implemented
    llm = FakeLLM()
    result = graph.run(db_path=db_file, only=["offer_insights"], model_factory=lambda spec: llm, registry=discover())
    assert result["status"] == "completed" and result["insights_stored"] == 1
    sent = json.dumps([m.content for call in llm.calls for m in call])
    assert "this_requisition_offers" in sent and "decline_reasons" in sent and "history_benchmark" in sent and "Smith" not in sent
    row = sqlite3.connect(db_file).execute("SELECT agent, extensions FROM agent_insights").fetchone()
    assert row[0] == "offer_insights" and json.loads(row[1])["history"]["requisitions"] == 3


def test_default_prompt_version_is_used_by_the_offer_agent(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_offers(c, 2)
    c.execute("INSERT INTO agent_prompts (agent, name, prompt, is_base, is_default) VALUES ('offer_insights', 'Base prompt', 'base text', 1, 0), ('offer_insights', 'Terse', 'Be terse about offers.', 0, 1)")
    c.commit()
    c.close()
    llm = FakeLLM()
    graph.run(db_path=db_file, only=["offer_insights"], model_factory=lambda spec: llm, registry=discover())
    assert llm.calls[0][0].content.startswith("Be terse about offers.")
    ext = json.loads(sqlite3.connect(db_file).execute("SELECT extensions FROM agent_insights").fetchone()[0])
    assert ext["prompt_version"]["name"] == "Terse"


def test_the_model_gets_a_glossary_of_only_the_codes_in_its_data(db_file):
    c = sqlite3.connect(db_file)
    drop_fixture_history(c)
    add_offers(c, 3)  # declines for compensation and for a counter-offer
    c.commit()
    c.close()
    llm = FakeLLM()
    graph.run(db_path=db_file, only=["offer_insights"], model_factory=lambda spec: llm, registry=discover())
    sent = json.loads(llm.calls[0][1].content.split("\n", 1)[1])
    assert sent["reason_code_glossary"] == {
        "OFR-COMP": {"description": "Higher compensation elsewhere", "group": "Offer"},
        "OFR-COUNTER": {"description": "Accepted a counter-offer from the current employer", "group": "Offer"}}  # no other code from the table
    assert llm.calls[0][1].content.count("Higher compensation elsewhere") == 1  # described once, not at every use
