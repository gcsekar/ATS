import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.DB_PATH || resolve(here, '../data/ats.db');
if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);

db.exec(`
  CREATE TABLE IF NOT EXISTS requisitions (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    title             TEXT    NOT NULL,
    skill_desc        TEXT    NOT NULL,
    role_family       TEXT    NOT NULL CHECK (role_family IN ('Engineering','Non-Engineering')),
    level             TEXT    NOT NULL,
    opened_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    status            TEXT    NOT NULL DEFAULT 'New' CHECK (status IN ('New','In-Progress','Canceled','Fulfilled')),
    target_close_days INTEGER NOT NULL CHECK (target_close_days > 0),
    num_roles         INTEGER NOT NULL DEFAULT 1 CHECK (num_roles > 0)
  );
`);
// Migration for databases created before num_roles existed.
if (!db.prepare('PRAGMA table_info(requisitions)').all().some((c) => c.name === 'num_roles')) {
  db.exec('ALTER TABLE requisitions ADD COLUMN num_roles INTEGER NOT NULL DEFAULT 1 CHECK (num_roles > 0)');
}

// Migration: quality of the job description (High / Medium / Low), when it was AI-generated.
if (!db.prepare('PRAGMA table_info(requisitions)').all().some((c) => c.name === 'jd_quality')) {
  db.exec("ALTER TABLE requisitions ADD COLUMN jd_quality TEXT CHECK (jd_quality IN ('High','Medium','Low'))");
}

// Sourcing SLA steps. parent_id NULL = main-flow step; otherwise a sub-step branching from the parent.
db.exec(`
  CREATE TABLE IF NOT EXISTS sla_steps (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id INTEGER REFERENCES sla_steps(id) ON DELETE CASCADE,
    position  INTEGER NOT NULL,
    name      TEXT    NOT NULL,
    sla_days  INTEGER NOT NULL CHECK (sla_days > 0)
  );
`);

// Sourcing channels: where candidates can be sourced from, per role family and level.
db.exec(`
  CREATE TABLE IF NOT EXISTS sourcing_channels (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
    category    TEXT NOT NULL CHECK (category IN ('Job Board','Platform','Agency')),
    role_family TEXT NOT NULL CHECK (role_family IN ('Engineering','Non-Engineering','Both')),
    description TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS sourcing_channel_levels (
    channel_id INTEGER NOT NULL REFERENCES sourcing_channels(id) ON DELETE CASCADE,
    level      TEXT NOT NULL,
    PRIMARY KEY (channel_id, level)
  );
`);

// Candidates submitted against a requisition, and the history of stages each one has entered.
db.exec(`
  CREATE TABLE IF NOT EXISTS candidates (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    req_id         INTEGER NOT NULL REFERENCES requisitions(id),
    source_channel TEXT    NOT NULL,
    name           TEXT    NOT NULL,
    skill_desc     TEXT    NOT NULL,
    applied_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE IF NOT EXISTS stage_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    candidate_id INTEGER NOT NULL REFERENCES candidates(id),
    stage        TEXT    NOT NULL,
    entered_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
`);

// Migration: stage exit tracking and feedback (KAN-17), and the rejections table.
const stageCols = db.prepare('PRAGMA table_info(stage_events)').all().map((c) => c.name);
for (const col of ['exited_at', 'outcome', 'feedback']) {
  if (!stageCols.includes(col)) db.exec(`ALTER TABLE stage_events ADD COLUMN ${col} TEXT`);
}
db.exec(`
  CREATE TABLE IF NOT EXISTS rejections (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    candidate_id INTEGER NOT NULL REFERENCES candidates(id),
    stage        TEXT    NOT NULL,
    reason_code  TEXT    NOT NULL,
    rejected_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
`);

// Migration: data quality of AI-sourced candidates (KAN-18) and the reason for that quality.
const candCols = db.prepare('PRAGMA table_info(candidates)').all().map((c) => c.name);
for (const col of ['data_quality', 'data_class']) {
  if (!candCols.includes(col)) db.exec(`ALTER TABLE candidates ADD COLUMN ${col} TEXT`);
}

// Migration (KAN-24): SLA figures saved when a stage is closed: the step's baseline SLA, the days actually
// taken (current SLA) and the delay beyond the baseline (0 when on time). All in days.
for (const col of ['baseline_sla_days', 'current_sla_days', 'sla_delay_days']) {
  if (!db.prepare('PRAGMA table_info(stage_events)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE stage_events ADD COLUMN ${col} REAL`);
}

// Migration: historical (generated) requisitions live beside the real ones, flagged (KAN-23).
if (!db.prepare('PRAGMA table_info(requisitions)').all().some((c) => c.name === 'is_history')) {
  db.exec('ALTER TABLE requisitions ADD COLUMN is_history INTEGER NOT NULL DEFAULT 0');
}
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_candidates_req ON candidates(req_id);
  CREATE INDEX IF NOT EXISTS idx_events_candidate ON stage_events(candidate_id);
  CREATE INDEX IF NOT EXISTS idx_rejections_candidate ON rejections(candidate_id);
`);

// Agent runs and the insights they produce (KAN-25). Written by the Python agents in /agents.
db.exec(`
  CREATE TABLE IF NOT EXISTS agent_runs (
    run_id            TEXT PRIMARY KEY,
    started_at        TEXT NOT NULL,
    finished_at       TEXT,
    status            TEXT NOT NULL,
    tiers             TEXT NOT NULL,
    requisition_count INTEGER NOT NULL DEFAULT 0,
    errors            TEXT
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
  CREATE INDEX IF NOT EXISTS idx_agent_insights_run ON agent_insights(run_id, agent);
`);

// LLM pricing (USD per 1M tokens) and which models each agent uses (KAN-29). Read by the Python agents.
db.exec(`
  CREATE TABLE IF NOT EXISTS llm_pricing (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    provider          TEXT NOT NULL,
    model             TEXT NOT NULL,
    model_id          TEXT NOT NULL,
    input_cost        REAL NOT NULL CHECK (input_cost >= 0),
    cached_input_cost REAL NOT NULL CHECK (cached_input_cost >= 0),
    output_cost       REAL NOT NULL CHECK (output_cost >= 0),
    UNIQUE (provider, model)
  );
  CREATE TABLE IF NOT EXISTS agent_config (
    agent                TEXT PRIMARY KEY,
    execution_model_id   INTEGER REFERENCES llm_pricing(id),
    validation_model_id  INTEGER REFERENCES llm_pricing(id)
  );
`);
// Global agent settings (key/value), e.g. how much of each run is sent to LangSmith (trace_mode: full | compact).
db.exec(`CREATE TABLE IF NOT EXISTS agent_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
// Prompt versions per agent (KAN-30). The base prompt (is_base) comes from agents/<agent>/prompt.md and cannot be removed;
// exactly one version per agent is the default, which the Python agents use.
db.exec(`
  CREATE TABLE IF NOT EXISTS agent_prompts (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    agent      TEXT NOT NULL,
    name       TEXT NOT NULL,
    prompt     TEXT NOT NULL,
    is_base    INTEGER NOT NULL DEFAULT 0,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (agent, name)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_prompt_default ON agent_prompts(agent) WHERE is_default = 1;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_prompt_base ON agent_prompts(agent) WHERE is_base = 1;
`);
// Which model is the default for each tier (small / medium / large); at most one model per tier.
if (!db.prepare('PRAGMA table_info(llm_pricing)').all().some((c) => c.name === 'default_tier')) {
  db.exec("ALTER TABLE llm_pricing ADD COLUMN default_tier TEXT CHECK (default_tier IN ('small','medium','large'))");
  db.exec("UPDATE llm_pricing SET default_tier = 'small' WHERE model_id = 'claude-haiku-5-5'");
  db.exec("UPDATE llm_pricing SET default_tier = 'medium' WHERE model_id = 'claude-sonnet-5-5'");
}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_llm_default_tier ON llm_pricing(default_tier) WHERE default_tier IS NOT NULL");
if (db.prepare('SELECT COUNT(*) AS n FROM llm_pricing').get().n === 0) {
  const ins = db.prepare('INSERT INTO llm_pricing (provider, model, model_id, input_cost, cached_input_cost, output_cost, default_tier) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const m of [
    ['Anthropic', 'Claude Sonnet 5.5', 'claude-sonnet-5-5', 2.0, 0.2, 10, 'medium'],
    ['Anthropic', 'Claude Haiku 5.5', 'claude-haiku-5-5', 0.1, 0.01, 0.5, 'small'],
    ['OpenAI', 'gpt-6.1-sol', 'gpt-6.1-sol', 2.0, 0.1, 10, null],
    ['OpenAI', 'gpt-6.1-terra', 'gpt-6.1-terra', 1.0, 0.05, 5, null],
    ['OpenAI', 'gpt-6-luna', 'gpt-6-luna', 0.1, 0.01, 0.5, null],
  ]) ins.run(...m);
}
