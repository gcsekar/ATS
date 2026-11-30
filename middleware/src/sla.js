import { db } from './db.js';
import { ValidationError } from './requisitions.js';

const MAX_NAME = 100;

const toStep = (r) => ({ id: r.id, name: r.name, sla_days: r.sla_days });

const DAY = 86400000;
const round2 = (x) => Math.round(x * 100) / 100;

// SLA figures for a stage that ran from `enteredAt` to `exitedAt` against a baseline of `baselineDays`.
export function metrics(baselineDays, enteredAt, exitedAt) {
  if (!Number.isFinite(baselineDays)) return { baseline_sla_days: null, current_sla_days: null, sla_delay_days: null };
  const taken = Math.max(0, (Date.parse(exitedAt) - Date.parse(enteredAt)) / DAY);
  return { baseline_sla_days: baselineDays, current_sla_days: round2(taken), sla_delay_days: round2(Math.max(0, taken - baselineDays)) };
}

// Baseline SLA (days) of a main step by name, or null (e.g. rejection sub-steps have no SLA).
export const baselineOf = (stage) => db.prepare('SELECT sla_days FROM sla_steps WHERE parent_id IS NULL AND name = ? ORDER BY id LIMIT 1').get(stage)?.sla_days ?? null;

// Fills in the SLA figures for closed stages that don't have them yet (older and generated history),
// using the SLA currently configured for the step. Safe to run repeatedly.
export function backfill() {
  return Number(db.prepare(`
    UPDATE stage_events SET
      baseline_sla_days = (SELECT sla_days FROM sla_steps WHERE parent_id IS NULL AND name = stage_events.stage ORDER BY id LIMIT 1),
      current_sla_days  = ROUND(MAX(0, julianday(exited_at) - julianday(entered_at)), 2),
      sla_delay_days    = ROUND(MAX(0, julianday(exited_at) - julianday(entered_at) - (SELECT sla_days FROM sla_steps WHERE parent_id IS NULL AND name = stage_events.stage ORDER BY id LIMIT 1)), 2)
    WHERE exited_at IS NOT NULL AND baseline_sla_days IS NULL
      AND EXISTS (SELECT 1 FROM sla_steps WHERE parent_id IS NULL AND name = stage_events.stage)`).run().changes);
}
backfill();

// Returns { steps: [{ id, name, sla_days, substeps: [{ id, name, sla_days }] }] } in flow order.
export function get() {
  const rows = db.prepare('SELECT * FROM sla_steps ORDER BY position, id').all();
  const steps = rows.filter((r) => r.parent_id === null).map((r) => ({ ...toStep(r), substeps: [] }));
  const byId = new Map(steps.map((s) => [s.id, s]));
  for (const r of rows) if (r.parent_id !== null) byId.get(r.parent_id)?.substeps.push(toStep(r));
  return { steps };
}

function validateStep(s, path, errors) {
  if (!s || typeof s !== 'object') return errors[path] = 'must be an object';
  const name = typeof s.name === 'string' ? s.name.trim() : '';
  if (!name) errors[`${path}.name`] = 'name is required';
  else if (name.length > MAX_NAME) errors[`${path}.name`] = `name must be at most ${MAX_NAME} characters`;
  if (!Number.isInteger(s.sla_days) || s.sla_days <= 0) errors[`${path}.sla_days`] = 'sla_days must be a positive integer';
  return { name, sla_days: s.sla_days };
}

export function validate(body = {}) {
  const errors = {};
  if (!Array.isArray(body.steps)) throw new ValidationError({ steps: 'steps must be an array' });
  const steps = body.steps.map((s, i) => {
    const base = validateStep(s, `steps[${i}]`, errors);
    const subs = s?.substeps ?? [];
    if (!Array.isArray(subs)) { errors[`steps[${i}].substeps`] = 'substeps must be an array'; return base; }
    return { ...base, substeps: subs.map((c, j) => validateStep(c, `steps[${i}].substeps[${j}]`, errors)) };
  });
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return steps;
}

// Replaces the whole configuration atomically; array order defines flow order.
export function replace(body) {
  const steps = validate(body);
  const ins = db.prepare('INSERT INTO sla_steps (parent_id, position, name, sla_days) VALUES (?, ?, ?, ?)');
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM sla_steps');
    steps.forEach((s, i) => {
      const { lastInsertRowid } = ins.run(null, i, s.name, s.sla_days);
      s.substeps.forEach((c, j) => ins.run(Number(lastInsertRowid), j, c.name, c.sla_days));
    });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return get();
}
