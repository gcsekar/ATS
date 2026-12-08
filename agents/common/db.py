"""SQLite access: read-only for ingestion, read-write for storing runs and insights."""
from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path

DEFAULT_DB = Path(__file__).resolve().parent.parent.parent / "middleware" / "data" / "ats.db"

# Same DDL as middleware/src/db.js, so the agents work standalone.
SCHEMA = """
CREATE TABLE IF NOT EXISTS agent_runs (
  run_id            TEXT PRIMARY KEY,
  started_at        TEXT NOT NULL,
  finished_at       TEXT,
  status            TEXT NOT NULL,
  tiers             TEXT NOT NULL,
  requisition_count INTEGER NOT NULL DEFAULT 0,
  errors            TEXT,
  name              TEXT,
  notes             TEXT
);
CREATE TABLE IF NOT EXISTS agent_insights (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id          TEXT NOT NULL REFERENCES agent_runs(run_id),
  agent           TEXT NOT NULL,
  recommendation  TEXT NOT NULL,
  evidence        TEXT NOT NULL,
  confidence      REAL NOT NULL,
  cost_of_insight TEXT NOT NULL,
  alternative     TEXT NOT NULL,
  extensions      TEXT NOT NULL DEFAULT '{}',
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS llm_pricing (
  id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, model TEXT NOT NULL, model_id TEXT NOT NULL,
  input_cost REAL NOT NULL, cached_input_cost REAL NOT NULL, output_cost REAL NOT NULL, default_tier TEXT, UNIQUE (provider, model)
);
CREATE TABLE IF NOT EXISTS agent_config (
  agent TEXT PRIMARY KEY, execution_model_id INTEGER REFERENCES llm_pricing(id), validation_model_id INTEGER REFERENCES llm_pricing(id)
);
CREATE TABLE IF NOT EXISTS run_analysis (
  run_id     TEXT PRIMARY KEY REFERENCES agent_runs(run_id),
  status     TEXT NOT NULL,
  model      TEXT,
  analysis   TEXT,
  error      TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS agent_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agent_prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
  is_base INTEGER NOT NULL DEFAULT 0, is_default INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_insights_run ON agent_insights(run_id, agent);
"""


def db_path(path: str | os.PathLike | None = None) -> Path:
    return Path(path or os.environ.get("ATS_DB_PATH") or DEFAULT_DB).expanduser().resolve()


def connect_ro(path=None) -> sqlite3.Connection:
    p = db_path(path)
    if not p.exists():
        raise FileNotFoundError(f"Database not found: {p}. Start the middleware once (cd middleware && npm start) to create it.")
    conn = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def connect_rw(path=None) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path(path))
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA)
    return conn


def start_run(conn, run_id: str, started_at: str, tiers: dict) -> None:
    conn.execute("INSERT INTO agent_runs (run_id, started_at, status, tiers) VALUES (?, ?, 'running', ?)", (run_id, started_at, json.dumps(tiers)))
    conn.commit()


def finish_run(conn, run_id: str, finished_at: str, status: str, requisition_count: int, errors: list[dict]) -> None:
    conn.execute("UPDATE agent_runs SET finished_at = ?, status = ?, requisition_count = ?, errors = ? WHERE run_id = ?",
                 (finished_at, status, requisition_count, json.dumps(errors) if errors else None, run_id))
    conn.commit()


def save_insights(conn, insights) -> int:
    """Stores validated Insight objects; one row each."""
    rows = [(i.run_id, i.agent, i.recommendation, json.dumps([e.model_dump() for e in i.evidence]), i.confidence,
             json.dumps(i.cost_of_insight.model_dump()), json.dumps(i.alternative.model_dump()), json.dumps(i.extensions)) for i in insights]
    conn.executemany("INSERT INTO agent_insights (run_id, agent, recommendation, evidence, confidence, cost_of_insight, alternative, extensions) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", rows)
    conn.commit()
    return len(rows)


def load_pricing(conn) -> dict:
    """model_id -> ModelSpec for every priced model (Settings > Agents > LLM Pricing)."""
    from .tiers import spec_from_row
    return {r["model_id"]: spec_from_row(r) for r in conn.execute("SELECT * FROM llm_pricing")}


def load_tier_models(conn) -> dict:
    """tier -> ModelSpec for the models tagged as a tier default in LLM Pricing."""
    from .tiers import spec_from_row
    return {r["default_tier"]: spec_from_row(r) for r in conn.execute("SELECT * FROM llm_pricing WHERE default_tier IS NOT NULL")}


def load_agent_models(conn) -> dict:
    """agent -> {"execution": ModelSpec|None, "validation": ModelSpec|None} (Settings > Agents > Configuration)."""
    from .tiers import spec_from_row
    models = {r["id"]: spec_from_row(r) for r in conn.execute("SELECT * FROM llm_pricing")}
    return {r["agent"]: {"execution": models.get(r["execution_model_id"]), "validation": models.get(r["validation_model_id"])}
            for r in conn.execute("SELECT * FROM agent_config")}


def load_default_prompt(conn, agent: str) -> dict | None:
    """The prompt version chosen as default for the agent (Settings > Agents > Configuration > Prompts), or None."""
    r = conn.execute("SELECT id, name, prompt, is_base FROM agent_prompts WHERE agent = ? AND is_default = 1", (agent,)).fetchone()
    return dict(r) if r and r["prompt"].strip() else None


def load_trace_mode(conn) -> str:
    """How much of each run is sent to LangSmith: "full" (default) or "compact" (Settings > Agents > Configuration)."""
    try:
        r = conn.execute("SELECT value FROM agent_settings WHERE key = 'trace_mode'").fetchone()
    except Exception:  # an older database without settings
        return "full"
    return r["value"] if r and r["value"] in ("full", "compact") else "full"


def load_run_insights(conn, run_id: str) -> list[dict]:
    """The stored insights of a run, with their row ids and decoded JSON columns."""
    rows = conn.execute("SELECT * FROM agent_insights WHERE run_id = ? ORDER BY id", (run_id,)).fetchall()
    return [{**dict(r), "evidence": json.loads(r["evidence"]), "alternative": json.loads(r["alternative"]), "extensions": json.loads(r["extensions"]),
             "cost_of_insight": json.loads(r["cost_of_insight"])} for r in rows]


def save_run_analysis(conn, run_id: str, status: str, model: str | None, analysis: dict | None, error: str | None = None) -> None:
    conn.execute("INSERT OR REPLACE INTO run_analysis (run_id, status, model, analysis, error) VALUES (?, ?, ?, ?, ?)",
                 (run_id, status, model, json.dumps(analysis) if analysis is not None else None, error))
    conn.commit()
