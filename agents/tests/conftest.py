import json
import subprocess
from pathlib import Path

import pytest
from langchain_core.messages import AIMessage

from common.schema import Alternative, EvidenceItem, ModelOutput

MIDDLEWARE = Path(__file__).resolve().parents[2] / "middleware"


@pytest.fixture()
def db_file(tmp_path):
    """A database with the real schema (created by the middleware) and a little data."""
    path = tmp_path / "ats.db"
    subprocess.run(["node", "--input-type=module", "-e", "import('./src/db.js')"], cwd=MIDDLEWARE, env={"DB_PATH": str(path), "PATH": __import__('os').environ["PATH"]}, check=True)
    import sqlite3
    c = sqlite3.connect(path)
    c.executescript("""
      INSERT INTO sla_steps (id, parent_id, position, name, sla_days) VALUES (1, NULL, 0, 'Screen', 3), (2, 1, 0, 'Screen Rejected', 1), (3, NULL, 1, 'Interview', 5);
      INSERT INTO sourcing_channels (id, name, category, role_family, description) VALUES (1, 'Dice', 'Job Board', 'Engineering', 'tech board');
      INSERT INTO sourcing_channel_levels VALUES (1, 'Senior (L4–L5)');
      INSERT INTO requisitions (id, title, skill_desc, role_family, level, status, target_close_days, num_roles, jd_quality, is_history) VALUES
        (1, 'Backend Engineer', 'Node, SQL', 'Engineering', 'Senior (L4–L5)', 'In-Progress', 30, 2, 'High', 0),
        (2, 'Old', 'x', 'Engineering', 'Senior (L4–L5)', 'Fulfilled', 30, 1, 'Low', 0),
        (3, 'History', 'x', 'Engineering', 'Senior (L4–L5)', 'In-Progress', 30, 1, 'Low', 1);
      INSERT INTO candidates (id, req_id, source_channel, name, skill_desc, applied_at, data_quality) VALUES
        (1, 1, 'Dice', 'Ann', 'Node', '2026-01-01T00:00:00.000Z', 'High'),
        (2, 1, 'Dice', 'Bob', 'SQL', '2026-01-01T00:00:00.000Z', 'Low'),
        (3, 3, 'Dice', 'Hist', 'x', '2026-01-01T00:00:00.000Z', 'Low');
      INSERT INTO stage_events (candidate_id, stage, entered_at, exited_at, outcome, feedback, baseline_sla_days, current_sla_days, sla_delay_days) VALUES
        (1, 'Screen', '2026-01-01T00:00:00.000Z', '2026-01-05T00:00:00.000Z', 'Approved', 'Good fit.', 3, 4, 1),
        (1, 'Interview', '2026-01-05T00:00:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL),
        (2, 'Screen', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'Rejected', 'Weak.', 3, 1, 0),
        (2, 'Screen Rejected', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'Rejected', 'Weak.', NULL, NULL, NULL),
        (3, 'Screen', '2026-01-01T00:00:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL);
      INSERT INTO rejections (candidate_id, stage, reason_code, rejected_at) VALUES (2, 'Screen', 'Weak.', '2026-01-02T00:00:00.000Z');
    """)
    c.commit()
    c.close()
    return path


class FakeLLM:
    """Stands in for a chat model: with_structured_output(...).invoke() returns a canned insight and token usage."""
    def __init__(self, output=None):
        self.output = output or ModelOutput(
            recommendation="Source more from Dice.", evidence=[EvidenceItem(type="stat", ref="x", value=0.4, score=None, candidate_ids=None, text=None)], confidence=0.7,
            alternative=Alternative(description="Use the small tier.", tradeoff="Lower cost, less nuance."), extensions_json='{"k": 1}')
        self.calls = []
        self.tool_script = []       # successive rounds of tool calls a bound model makes: [[{"name": ..., "args": {...}}, ...], ...]
        self.tool_rounds = []       # the messages each tool-calling round was given

    def bind_tools(self, tools):
        outer = self

        class Bound:
            def invoke(self, messages, config=None):
                outer.tool_rounds.append(list(messages))
                plan = outer.tool_script.pop(0) if outer.tool_script else []
                calls = [{"name": c["name"], "args": c["args"], "id": f"call_{len(outer.tool_rounds)}_{i}", "type": "tool_call"} for i, c in enumerate(plan)]
                return AIMessage(content="" if calls else "DONE", tool_calls=calls, usage_metadata={"input_tokens": 30, "output_tokens": 5, "total_tokens": 35})
        return Bound()

    def with_structured_output(self, schema, include_raw=False, method=None):
        outer = self

        class Runner:
            def invoke(self, messages, config=None):
                outer.calls.append(messages)
                if schema.__name__ == "RunJudgment":  # the orchestrator's run-level judge: judge every insight it is shown as sound
                    ids = [i["insight_id"] for i in json.loads(messages[1].content.split("\n", 1)[1])["insights"]]
                    agents = sorted({i["agent"] for i in json.loads(messages[1].content.split("\n", 1)[1])["insights"]})
                    parsed = schema(overall_trust="High", overall_summary="All insights are sound.", cross_agent_issues=[], top_actions=["Act."],
                                    insights=[dict(insight_id=i, actionable=True, actionable_reason="Names a stage.", grounded=True, grounded_reason="Cites data.", unsupported_claims=[]) for i in ids],
                                    agents=[dict(agent=a, summary="Reliable.", concerns=[]) for a in agents])
                    return {"raw": AIMessage(content="", usage_metadata={"input_tokens": 50, "output_tokens": 10, "total_tokens": 60}), "parsed": parsed}
                return {"raw": AIMessage(content="", usage_metadata={"input_tokens": 100, "output_tokens": 20, "total_tokens": 120}), "parsed": outer.output}
        return Runner()
