// Reject reason codes: the controlled list of why a candidate was rejected or declined an offer.
import { db } from './db.js';
import { ValidationError } from './requisitions.js';

export const GROUPS = ['Offer', 'Sourcing', 'Job description', 'Technical', 'Leadership', 'Soft skills', 'Other'];
const MAX_LABEL = 120;

const toApi = (r) => ({ code: r.code, label: r.label, group: r.group_name, pattern: r.pattern, sort_order: r.sort_order, is_active: !!r.is_active, uses: r.uses ?? 0 });
const SELECT = 'SELECT r.*, (SELECT COUNT(*) FROM rejections j WHERE j.reason_cd = r.code) AS uses FROM reject_reasons r';

// Which groups apply to a stage: offers have their own reasons, soft-skill / leadership rounds theirs, everything else the screening / technical ones.
export function groupsForStage(stage) {
  if (!stage) return null;
  if (/offer/i.test(stage)) return ['Offer', 'Other'];
  if (/soft|leadership/i.test(stage)) return ['Soft skills', 'Leadership', 'Other'];
  return ['Technical', 'Job description', 'Sourcing', 'Other'];
}

export function list({ stage, all = false } = {}) {
  const groups = groupsForStage(stage);
  return db.prepare(`${SELECT} ${all ? '' : 'WHERE r.is_active = 1'} ORDER BY r.sort_order, r.code`).all()
    .filter((r) => !groups || groups.includes(r.group_name)).map(toApi);
}

// Rejections that still have no code (their note matched no pattern).
export const uncodedCount = () => db.prepare('SELECT COUNT(*) AS n FROM rejections WHERE reason_cd IS NULL').get().n;

export const get = (code) => db.prepare('SELECT * FROM reject_reasons WHERE code = ?').get(code);
export const labelOf = (code) => get(code)?.label ?? null;

// The code for a free-text note: the first active code (in sort order) whose pattern matches, or null.
let compiled = null, compiledKey = '';
function rules() {
  const rows = db.prepare("SELECT code, pattern FROM reject_reasons WHERE is_active = 1 AND pattern != '' ORDER BY sort_order, code").all();
  const key = JSON.stringify(rows);
  if (key !== compiledKey) {
    compiled = rows.flatMap((r) => { try { return [[r.code, new RegExp(r.pattern, 'i')]]; } catch { return []; } });
    compiledKey = key;
  }
  return compiled;
}
export const classify = (text) => rules().find(([, rx]) => rx.test(text ?? ''))?.[0] ?? null;

// The code to store for a rejection: the one chosen by the user, else the one the note matches, else none.
export function resolve(chosen, text) {
  if (chosen === undefined || chosen === null || chosen === '') return classify(text);
  const r = typeof chosen === 'string' ? get(chosen) : null;
  if (!r || !r.is_active) throw new ValidationError({ reason_cd: 'reason_cd must be the code of an active reject reason' });
  return r.code;
}

// Codes rejections that have none yet (older history, generated data). Safe to run repeatedly.
export function backfill() {
  const rows = db.prepare('SELECT id, reason_code FROM rejections WHERE reason_cd IS NULL').all();
  if (!rows.length) return 0;
  const set = db.prepare('UPDATE rejections SET reason_cd = ? WHERE id = ?');
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) { const c = classify(r.reason_code); if (c) { set.run(c, r.id); n += 1; } }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return n;
}
backfill();

function validate(body, existing) {
  const errors = {};
  const code = existing ? existing.code : (typeof body.code === 'string' ? body.code.trim().toUpperCase() : '');
  if (!existing) {
    if (!/^[A-Z]{2,6}-[A-Z0-9]{2,16}$/.test(code)) errors.code = 'code must look like TECH-DEPTH (letters, a dash, then letters or digits)';
    else if (get(code)) errors.code = `code ${code} already exists`;
  }
  const label = body.label === undefined ? existing?.label : (typeof body.label === 'string' ? body.label.trim() : '');
  if (!label) errors.label = 'label is required';
  else if (label.length > MAX_LABEL) errors.label = `label must be at most ${MAX_LABEL} characters`;
  const group = body.group === undefined ? existing?.group_name : body.group;
  if (!GROUPS.includes(group)) errors.group = `group must be one of: ${GROUPS.join(', ')}`;
  const pattern = body.pattern === undefined ? (existing?.pattern ?? '') : body.pattern;
  if (typeof pattern !== 'string') errors.pattern = 'pattern must be text';
  else { try { new RegExp(pattern, 'i'); } catch { errors.pattern = 'pattern must be a valid regular expression'; } }
  const active = body.is_active === undefined ? (existing ? !!existing.is_active : true) : body.is_active;
  if (typeof active !== 'boolean') errors.is_active = 'is_active must be true or false';
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return { code, label, group, pattern, active };
}

export function create(body = {}) {
  const v = validate(body, null);
  const next = (db.prepare('SELECT MAX(sort_order) AS m FROM reject_reasons').get().m ?? 0) + 10;
  db.prepare('INSERT INTO reject_reasons (code, label, group_name, pattern, sort_order, is_active) VALUES (?, ?, ?, ?, ?, ?)').run(v.code, v.label, v.group, v.pattern, next, v.active ? 1 : 0);
  return toApi(db.prepare(`${SELECT} WHERE r.code = ?`).get(v.code));
}

// Codes are never deleted (rejections refer to them); an unused one is switched off with is_active = false.
export function update(code, body = {}) {
  const cur = get(code);
  if (!cur) return null;
  const v = validate(body, cur);
  db.prepare('UPDATE reject_reasons SET label = ?, group_name = ?, pattern = ?, is_active = ? WHERE code = ?').run(v.label, v.group, v.pattern, v.active ? 1 : 0, cur.code);
  return toApi(db.prepare(`${SELECT} WHERE r.code = ?`).get(cur.code));
}

// The order is the matching order for notes without a code (first match wins), so it can be changed: swap with the neighbour.
export function move(code, direction) {
  const rows = db.prepare('SELECT code, sort_order FROM reject_reasons ORDER BY sort_order, code').all();
  const i = rows.findIndex((r) => r.code === code);
  if (i < 0) return null;
  if (!['up', 'down'].includes(direction)) throw new ValidationError({ direction: 'direction must be up or down' });
  const j = direction === 'up' ? i - 1 : i + 1;
  if (j >= 0 && j < rows.length) {
    const upd = db.prepare('UPDATE reject_reasons SET sort_order = ? WHERE code = ?');
    upd.run(rows[j].sort_order, rows[i].code);
    upd.run(rows[i].sort_order, rows[j].code);
  }
  return list({ all: true });
}
