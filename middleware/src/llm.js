// LLM pricing and per-agent model configuration (KAN-29).
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './db.js';
import { ValidationError } from './requisitions.js';

export const PROVIDERS = ['Anthropic', 'OpenAI'];
export const TIERS = ['small', 'medium', 'large'];
export const AGENTS_DIR = process.env.AGENTS_DIR || resolve(dirname(fileURLToPath(import.meta.url)), '../../agents');
const NOT_AGENTS = new Set(['common', 'orchestrator', 'tests']);

const toApi = (r) => r && { id: r.id, provider: r.provider, model: r.model, model_id: r.model_id, input_cost: r.input_cost, cached_input_cost: r.cached_input_cost, output_cost: r.output_cost, default_tier: r.default_tier ?? null };

export const listModels = () => db.prepare('SELECT * FROM llm_pricing ORDER BY provider, id').all().map(toApi);
export const getModel = (id) => toApi(db.prepare('SELECT * FROM llm_pricing WHERE id = ?').get(Number(id)));

export function validateModel(body = {}) {
  const errors = {};
  const str = (k) => (typeof body[k] === 'string' ? body[k].trim() : '');
  const provider = str('provider'), model = str('model'), model_id = str('model_id') || model;
  if (!PROVIDERS.includes(provider)) errors.provider = `provider must be one of: ${PROVIDERS.join(', ')}`;
  if (!model) errors.model = 'model is required';
  else if (model.length > 100) errors.model = 'model must be at most 100 characters';
  if (model_id.length > 100) errors.model_id = 'model_id must be at most 100 characters';
  const cost = (k) => {
    const v = body[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) errors[k] = `${k} must be a number of 0 or more (USD per 1M tokens)`;
    return v;
  };
  const input_cost = cost('input_cost'), cached_input_cost = cost('cached_input_cost'), output_cost = cost('output_cost');
  const default_tier = body.default_tier === undefined || body.default_tier === null || body.default_tier === '' ? null : body.default_tier;
  if (default_tier !== null && !TIERS.includes(default_tier)) errors.default_tier = `default_tier must be one of: ${TIERS.join(', ')}, or empty`;
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return { provider, model, model_id, input_cost, cached_input_cost, output_cost, default_tier };
}

const duplicate = (v, exceptId) =>
  db.prepare('SELECT 1 FROM llm_pricing WHERE provider = ? AND model = ? COLLATE NOCASE AND id != ?').get(v.provider, v.model, exceptId ?? -1);

function inTransaction(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function createModel(body) {
  const v = validateModel(body);
  if (duplicate(v)) throw new ValidationError({ model: `${v.provider} ${v.model} already exists` });
  return inTransaction(() => {
    if (v.default_tier) db.prepare('UPDATE llm_pricing SET default_tier = NULL WHERE default_tier = ?').run(v.default_tier); // one model per tier
    const r = db.prepare('INSERT INTO llm_pricing (provider, model, model_id, input_cost, cached_input_cost, output_cost, default_tier) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(v.provider, v.model, v.model_id, v.input_cost, v.cached_input_cost, v.output_cost, v.default_tier);
    return getModel(r.lastInsertRowid);
  });
}

export function updateModel(id, body) {
  const cur = getModel(id);
  if (!cur) return null;
  const v = validateModel(body);
  if (duplicate(v, cur.id)) throw new ValidationError({ model: `${v.provider} ${v.model} already exists` });
  return inTransaction(() => {
    if (v.default_tier) db.prepare('UPDATE llm_pricing SET default_tier = NULL WHERE default_tier = ? AND id != ?').run(v.default_tier, cur.id);
    db.prepare('UPDATE llm_pricing SET provider = ?, model = ?, model_id = ?, input_cost = ?, cached_input_cost = ?, output_cost = ?, default_tier = ? WHERE id = ?')
      .run(v.provider, v.model, v.model_id, v.input_cost, v.cached_input_cost, v.output_cost, v.default_tier, cur.id);
    return getModel(cur.id);
  });
}

export function removeModel(id) {
  const cur = getModel(id);
  if (!cur) return false;
  const used = db.prepare('SELECT agent FROM agent_config WHERE execution_model_id = ? OR validation_model_id = ?').all(cur.id, cur.id).map((r) => r.agent);
  if (used.length) throw new ValidationError({ model: `${cur.model} is used by: ${used.join(', ')}. Change those agents first.` });
  db.prepare('DELETE FROM llm_pricing WHERE id = ?').run(cur.id);
  return true;
}

// Agents are the folders under /agents that contain an agent.py (same rule as the Python orchestrator).
// The Orchestrator is configured like an agent (the model that judges each run, versioned prompts) but is not a sub-agent.
export const ORCHESTRATOR = 'orchestrator';
const ORCHESTRATOR_DESCRIPTION = 'Judges the consolidated output of every run: is each insight actionable, grounded and free of unsupported claims. Uses the validation LLM.';

export function agentNames() {
  if (!existsSync(AGENTS_DIR)) return [];
  const subAgents = readdirSync(AGENTS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !NOT_AGENTS.has(d.name) && !/^[._]/.test(d.name) && existsSync(resolve(AGENTS_DIR, d.name, 'agent.py')))
    .map((d) => d.name).sort();
  return existsSync(resolve(AGENTS_DIR, ORCHESTRATOR, 'prompt.md')) ? [ORCHESTRATOR, ...subAgents] : subAgents;
}

const describe = (name) => {
  if (name === ORCHESTRATOR) return ORCHESTRATOR_DESCRIPTION;
  const m = /^\s*description\s*=\s*"([^"]*)"/m.exec(readFileSync(resolve(AGENTS_DIR, name, 'agent.py'), 'utf8'));
  return m ? m[1] : '';
};

export const TRACE_MODES = ['full', 'compact'];
export const getTraceMode = () => db.prepare("SELECT value FROM agent_settings WHERE key = 'trace_mode'").get()?.value ?? 'full';

// Settings that apply to every agent. trace_mode only has an effect when LANGSMITH_TRACING=true in agents/.env.
export function updateAgentSettings(body = {}) {
  if (!TRACE_MODES.includes(body.trace_mode)) throw new ValidationError({ trace_mode: `trace_mode must be one of: ${TRACE_MODES.join(', ')}` });
  db.prepare("INSERT INTO agent_settings (key, value) VALUES ('trace_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(body.trace_mode);
  return { trace_mode: getTraceMode() };
}

export function listAgentConfig() {
  const cfg = new Map(db.prepare('SELECT * FROM agent_config').all().map((r) => [r.agent, r]));
  return {
    settings: { trace_mode: getTraceMode() },
    models: listModels(),
    agents: agentNames().map((a) => ({
      agent: a, description: describe(a), kind: a === ORCHESTRATOR ? 'orchestrator' : 'agent',
      execution_model_id: cfg.get(a)?.execution_model_id ?? null,
      validation_model_id: cfg.get(a)?.validation_model_id ?? null,
    })),
  };
}

export function updateAgentConfig(agent, body = {}) {
  if (!agentNames().includes(agent)) return null;
  const errors = {};
  const pick = (k) => {
    const v = body[k];
    if (v === null || v === undefined || v === '') return null;
    if (!Number.isInteger(v) || !getModel(v)) errors[k] = 'must be the id of a configured model, or null';
    return v;
  };
  const exec = agent === ORCHESTRATOR ? null : pick('execution_model_id'), val = pick('validation_model_id'); // the orchestrator only has a validation (judge) LLM
  if (Object.keys(errors).length) throw new ValidationError(errors);
  db.prepare(`INSERT INTO agent_config (agent, execution_model_id, validation_model_id) VALUES (?, ?, ?)
    ON CONFLICT(agent) DO UPDATE SET execution_model_id = excluded.execution_model_id, validation_model_id = excluded.validation_model_id`).run(agent, exec, val);
  return listAgentConfig().agents.find((a) => a.agent === agent);
}
