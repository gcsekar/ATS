import { db } from './db.js';

export const ROLE_FAMILIES = ['Engineering', 'Non-Engineering'];

export const LEVELS = [
  { value: 'Junior (L1–L2)', desc: 'Learns systems and delivers small, well-defined tasks with close guidance.' },
  { value: 'Mid-Level (L2–L3)', desc: 'Owns features or components end-to-end and handles standard technical problems independently.' },
  { value: 'Senior (L4–L5)', desc: 'Designs complex systems, solves ambiguous problems, mentors teammates, and raises team quality.' },
  { value: 'Staff / Principal (L6–L8)', desc: 'Sets cross-team technical architecture, drives high-impact initiatives, and influences long-term engineering direction without direct people management.' },
  { value: 'Manager (EM)', desc: 'Manages people, hiring, performance, and execution for one or more engineering teams.' },
  { value: 'Director / VP', desc: 'Leads multiple engineering groups, sets department strategy, and manages budgets.' },
  { value: 'Chief Technology Officer (CTO)', desc: 'Owns overall technical vision, engineering strategy, and alignment with business goals.' },
];

export const JD_QUALITIES = ['High', 'Medium', 'Low'];
export const STATUSES = ['New', 'In-Progress', 'Canceled', 'Fulfilled'];

export class ValidationError extends Error {
  constructor(errors) {
    super('Validation failed');
    this.errors = errors;
  }
}

const toApi = (row) => row && {
  req_id: `REQ-${String(row.id).padStart(4, '0')}`,
  title: row.title,
  skill_desc: row.skill_desc,
  role_family: row.role_family,
  level: row.level,
  opened_at: row.opened_at,
  status: row.status,
  target_close_days: row.target_close_days,
  num_roles: row.num_roles,
  jd_quality: row.jd_quality ?? null,
};

// "REQ-0007" (or "7") -> 7, otherwise null
export const parseId = (reqId) => {
  const m = /^(?:REQ-)?(\d+)$/i.exec(String(reqId));
  return m ? Number(m[1]) : null;
};

export function validateNew(body = {}) {
  const errors = {};
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const skill_desc = typeof body.skill_desc === 'string' ? body.skill_desc.trim() : '';
  if (!title) errors.title = 'title is required';
  if (!skill_desc) errors.skill_desc = 'skill_desc is required';
  if (!ROLE_FAMILIES.includes(body.role_family)) errors.role_family = `role_family must be one of: ${ROLE_FAMILIES.join(', ')}`;
  if (!LEVELS.some((l) => l.value === body.level)) errors.level = `level must be one of: ${LEVELS.map((l) => l.value).join('; ')}`;
  const days = body.target_close_days;
  if (!Number.isInteger(days) || days <= 0) errors.target_close_days = 'target_close_days must be a positive integer';
  // Number of roles to hire: defaults to 1 when omitted, must be a positive integer otherwise.
  const num_roles = body.num_roles === undefined ? 1 : body.num_roles;
  if (!Number.isInteger(num_roles) || num_roles <= 0) errors.num_roles = 'num_roles must be a positive integer (at least 1)';
  // Quality of the job description: optional (null when it was written by hand).
  const jd_quality = body.jd_quality === undefined || body.jd_quality === null || body.jd_quality === '' ? null : body.jd_quality;
  if (jd_quality !== null && !JD_QUALITIES.includes(jd_quality)) errors.jd_quality = `jd_quality must be one of: ${JD_QUALITIES.join(', ')}`;
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return { title, skill_desc, role_family: body.role_family, level: body.level, target_close_days: days, num_roles, jd_quality };
}

export function list() {
  return db.prepare('SELECT * FROM requisitions WHERE is_history = 0 ORDER BY id DESC').all().map(toApi);
}

export function get(reqId) {
  const id = parseId(reqId);
  if (id === null) return null;
  return toApi(db.prepare('SELECT * FROM requisitions WHERE id = ?').get(id));
}

// req_id, opened_at and status are always system-assigned (status starts as New).
export function create(body) {
  const v = validateNew(body);
  const r = db.prepare(
    'INSERT INTO requisitions (title, skill_desc, role_family, level, target_close_days, num_roles, jd_quality) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(v.title, v.skill_desc, v.role_family, v.level, v.target_close_days, v.num_roles, v.jd_quality);
  return get(Number(r.lastInsertRowid));
}

// The only edit allowed on a requisition is cancelling it (KAN-20). Cancelling is a complete delete: the
// requisition plus its candidates, stage history/feedback and rejections (interview details live in
// stage_events) are removed from the database. Returns the requisition as it was, with status 'Canceled'.
export function update(reqId, body = {}) {
  const current = get(reqId);
  if (!current) return null;
  const extra = Object.keys(body).filter((k) => k !== 'status');
  if (extra.length || body.status !== 'Canceled') {
    throw new ValidationError({ status: 'The only allowed edit is to cancel: send {"status":"Canceled"}' });
  }
  if (current.status === 'Fulfilled') throw new ValidationError({ status: 'A fulfilled requisition cannot be canceled' });
  const id = parseId(reqId);
  const cands = '(SELECT id FROM candidates WHERE req_id = ?)';
  db.exec('BEGIN');
  try {
    db.prepare(`DELETE FROM rejections WHERE candidate_id IN ${cands}`).run(id);
    db.prepare(`DELETE FROM stage_events WHERE candidate_id IN ${cands}`).run(id);
    db.prepare('DELETE FROM candidates WHERE req_id = ?').run(id);
    db.prepare('DELETE FROM requisitions WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { ...current, status: 'Canceled' };
}
