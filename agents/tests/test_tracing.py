import sqlite3

from common import db, tracing
from orchestrator import graph
from tests.conftest import FakeLLM
from tests.test_framework import DemoAgent


def test_shrink_shortens_long_text_and_lists_but_keeps_structure_and_numbers():
    data = {"text": "x" * 5000, "short": "ok", "n": 7, "items": list(range(20)), "deep": {"a": [{"b": "y" * 2000}]}, "usage": {"input_tokens": 123}}
    out = tracing.shrink(data)
    assert len(out["text"]) < 1100 and out["text"].endswith("more characters omitted from the trace]") and out["short"] == "ok" and out["n"] == 7
    assert out["items"][:5] == [0, 1, 2, 3, 4] and out["items"][5] == "[15 more items omitted from the trace]" and len(out["items"]) == 6
    assert out["deep"]["a"][0]["b"].startswith("y" * 1000) and out["usage"] == {"input_tokens": 123}
    assert data["text"] == "x" * 5000  # the original is untouched
    assert len(__import__("json").dumps(out)) < len(__import__("json").dumps(data)) / 3


def test_trace_mode_comes_from_the_database_and_the_cli_overrides_it(db_file, monkeypatch):
    c = sqlite3.connect(db_file)
    conn = db.connect_ro(db_file)
    assert db.load_trace_mode(conn) == "full"                      # default
    c.execute("INSERT INTO agent_settings (key, value) VALUES ('trace_mode', 'compact')")
    c.commit()
    assert db.load_trace_mode(db.connect_ro(db_file)) == "compact"
    seen = []
    monkeypatch.setattr(tracing, "configure", lambda mode: seen.append(mode) or True)
    r = graph.run(db_path=db_file, model_factory=lambda s: FakeLLM(), registry={"demo": DemoAgent()})
    assert seen == ["compact"] and r["tracing"] == {"enabled": True, "mode": "compact"}
    r = graph.run(db_path=db_file, model_factory=lambda s: FakeLLM(), registry={"demo": DemoAgent()}, trace_mode="full")
    assert seen == ["compact", "full"] and r["tracing"]["mode"] == "full"


def test_configure_does_nothing_when_tracing_is_off(monkeypatch):
    monkeypatch.setattr(tracing, "tracing_on", lambda: False)
    assert tracing.configure("compact") is False


def test_compact_mode_installs_a_client_that_shrinks_inputs_and_outputs(monkeypatch):
    monkeypatch.setattr(tracing, "tracing_on", lambda: True)
    monkeypatch.setenv("LANGSMITH_API_KEY", "lsv2_test")
    import langsmith.run_trees as rt
    old = rt._CLIENT
    try:
        assert tracing.configure("compact") is True
        client = rt._CLIENT
        big = {"payload": ["z" * 3000] * 10}
        assert client._hide_run_inputs(big) == tracing.shrink(big)
        assert client._hide_run_outputs(big) == tracing.shrink(big)
        assert tracing.configure("full") is True and rt._CLIENT._hide_inputs is None or rt._CLIENT._hide_inputs is False
    finally:
        rt._CLIENT = old

