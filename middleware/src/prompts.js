// Prompt versions for each agent (KAN-30).
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { db } from './db.js';
import { agentNames, AGENTS_DIR } from './llm.js';
import { ValidationError } from './requisitions.js';

export const BASE_NAME = 'Base prompt';
const MAX_NAME = 80, MAX_PROMPT = 20000;

const toApi = (r) => ({ id: r.id, agent: r.agent, name: r.name, prompt: r.prompt, is_base: !!r.is_base, is_default: !!r.is_default, created_at: r.created_at });
const get = (agent, id) => db.prepare('SELECT * FROM agent_prompts WHERE agent = ? AND id = ?').get(agent, Number(id));

function inTransaction(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// The base prompt always mirrors agents/<agent>/prompt.md (empty for agents not built yet). It is created the first time the agent
// is seen and refreshed whenever the file changes, so a base created while the agent was a placeholder picks up the real prompt.
// Copies made from it are never touched.
function ensureBase(agent) {
  const file = resolve(AGENTS_DIR, agent, 'prompt.md');
  const text = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  const base = db.prepare('SELECT id, prompt FROM agent_prompts WHERE agent = ? AND is_base = 1').get(agent);
  if (base) {
    if (text && base.prompt !== text) db.prepare('UPDATE agent_prompts SET prompt = ? WHERE id = ?').run(text, base.id);
    return;
  }
  const hasDefault = db.prepare('SELECT 1 FROM agent_prompts WHERE agent = ? AND is_default = 1').get(agent);
  db.prepare('INSERT INTO agent_prompts (agent, name, prompt, is_base, is_default) VALUES (?, ?, ?, 1, ?)').run(agent, BASE_NAME, text, hasDefault ? 0 : 1);
}

export function list(agent) {
  if (!agentNames().includes(agent)) return null;
  ensureBase(agent);
  return db.prepare('SELECT * FROM agent_prompts WHERE agent = ? ORDER BY is_base DESC, id').all(agent).map(toApi);
}

function cleanName(body, agent, exceptId) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const errors = {};
  if (!name) errors.name = 'name is required';
  else if (name.length > MAX_NAME) errors.name = `name must be at most ${MAX_NAME} characters`;
  else if (db.prepare('SELECT 1 FROM agent_prompts WHERE agent = ? AND name = ? COLLATE NOCASE AND id != ?').get(agent, name, exceptId ?? -1)) errors.name = `a prompt named "${name}" already exists`;
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return name;
}

// Copies an existing version (copy_from = its id, the base prompt when omitted) under a new name.
export function create(agent, body = {}) {
  if (!agentNames().includes(agent)) return null;
  ensureBase(agent);
  const src = body.copy_from === undefined || body.copy_from === null ? db.prepare('SELECT * FROM agent_prompts WHERE agent = ? AND is_base = 1').get(agent) : get(agent, body.copy_from);
  if (!src) throw new ValidationError({ copy_from: 'must be the id of an existing prompt of this agent' });
  const name = cleanName(body, agent);
  const r = db.prepare('INSERT INTO agent_prompts (agent, name, prompt) VALUES (?, ?, ?)').run(agent, name, src.prompt);
  return toApi(get(agent, r.lastInsertRowid));
}

// Edits name and/or prompt of a copy, and/or makes it the default. The base prompt can only be made the default.
export function update(agent, id, body = {}) {
  if (!agentNames().includes(agent)) return null;
  ensureBase(agent);
  const cur = get(agent, id);
  if (!cur) return null;
  const edits = body.name !== undefined || body.prompt !== undefined;
  if (edits && cur.is_base) throw new ValidationError({ prompt: 'the base prompt cannot be edited; copy it and edit the copy' });
  const name = body.name !== undefined ? cleanName(body, agent, cur.id) : cur.name;
  let prompt = cur.prompt;
  if (body.prompt !== undefined) {
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new ValidationError({ prompt: 'prompt is required' });
    if (body.prompt.length > MAX_PROMPT) throw new ValidationError({ prompt: `prompt must be at most ${MAX_PROMPT} characters` });
    prompt = body.prompt;
  }
  return inTransaction(() => {
    db.prepare('UPDATE agent_prompts SET name = ?, prompt = ? WHERE id = ?').run(name, prompt, cur.id);
    if (body.is_default === true) {
      db.prepare('UPDATE agent_prompts SET is_default = 0 WHERE agent = ?').run(agent);
      db.prepare('UPDATE agent_prompts SET is_default = 1 WHERE id = ?').run(cur.id);
    }
    return toApi(get(agent, cur.id));
  });
}

// Removes a copy; if it was the default, the base prompt becomes the default again. Returns null if not found.
export function remove(agent, id) {
  if (!agentNames().includes(agent)) return null;
  ensureBase(agent);
  const cur = get(agent, id);
  if (!cur) return null;
  if (cur.is_base) throw new ValidationError({ prompt: 'the base prompt cannot be deleted' });
  inTransaction(() => {
    db.prepare('DELETE FROM agent_prompts WHERE id = ?').run(cur.id);
    if (cur.is_default) db.prepare('UPDATE agent_prompts SET is_default = 1 WHERE agent = ? AND is_base = 1').run(agent);
  });
  return true;
}
