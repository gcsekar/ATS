import { db } from './db.js';
import * as reqs from './requisitions.js';
import * as sla from './sla.js';
import * as sourcing from './sourcing.js';
import * as reasons from './reasons.js';
import * as interviews from './interviews.js';

const ACTIVE = ['New', 'In-Progress'];
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

const candId = (id) => `CAND-${String(id).padStart(4, '0')}`;
// Current stage = the most recent stage event.
const SELECT = `
  SELECT c.*, e.stage, e.entered_at, e.outcome
  FROM candidates c
  JOIN stage_events e ON e.id = (SELECT MAX(id) FROM stage_events WHERE candidate_id = c.id)
`;

// A candidate sitting in a rejection sub-step has been rejected, however it got there; the process ends.
const inRejectionStep = (stage) => Boolean(db.prepare('SELECT 1 FROM sla_steps WHERE parent_id IS NOT NULL AND name = ?').get(stage));

const toApi = (r) => r && {
  status: r.outcome === 'Rejected' || inRejectionStep(r.stage) ? 'Rejected' : 'Active',
  candidate_id: candId(r.id),
  req_id: `REQ-${String(r.req_id).padStart(4, '0')}`,
  source_channel: r.source_channel,
  name: r.name,
  skill_desc: r.skill_desc,
  applied_at: r.applied_at,
  stage: r.stage,
  stage_entered_at: r.entered_at,
  data_quality: r.data_quality,
  data_class: r.data_class,
};

export function list(reqId) {
  if (reqId === undefined) return db.prepare(`${SELECT} WHERE c.req_id NOT IN (SELECT id FROM requisitions WHERE is_history = 1) ORDER BY c.id DESC`).all().map(toApi);
  const id = reqs.parseId(reqId);
  if (id === null) return [];
  return db.prepare(`${SELECT} WHERE c.req_id = ? ORDER BY c.id`).all(id).map(toApi);
}

export const get = (id) => toApi(db.prepare(`${SELECT} WHERE c.id = ?`).get(Number(id)));

export function validate(body = {}) {
  const errors = {};
  const str = (k) => (typeof body[k] === 'string' ? body[k].trim() : '');
  const name = str('name'), skill_desc = str('skill_desc'), source_channel = str('source_channel');
  const reqId = reqs.parseId(body.req_id);
  if (reqId === null) errors.req_id = 'req_id is required';
  if (!name) errors.name = 'name is required';
  else if (name.length > 100) errors.name = 'name must be at most 100 characters';
  if (!skill_desc) errors.skill_desc = 'skill_desc is required';
  if (!source_channel) errors.source_channel = 'source_channel is required';
  else if (!sourcing.list().some((c) => c.name.toLowerCase() === source_channel.toLowerCase())) {
    errors.source_channel = 'source_channel must be a configured sourcing channel';
  }
  if (Object.keys(errors).length) throw new reqs.ValidationError(errors);
  const channel = sourcing.list().find((c) => c.name.toLowerCase() === source_channel.toLowerCase()).name;
  return { reqId, name, skill_desc, source_channel: channel };
}

// Saves the candidate, records the first SLA stage as its first stage event and, if the
// requisition was New, moves it to In-Progress — all in one transaction.
export function create(body) {
  const v = validate(body);
  const req = reqs.get(v.reqId);
  if (!req) throw new reqs.ValidationError({ req_id: 'Requisition not found' });
  if (!ACTIVE.includes(req.status)) throw new reqs.ValidationError({ req_id: `Candidates can only be added to an active requisition (this one is ${req.status})` });
  const first = sla.get().steps[0];
  if (!first) throw badRequest('No SLA target steps are defined. Configure them under Settings > Sourcing > SLA Targets first.');

  db.exec('BEGIN');
  try {
    const r = db.prepare('INSERT INTO candidates (req_id, source_channel, name, skill_desc) VALUES (?, ?, ?, ?)')
      .run(v.reqId, v.source_channel, v.name, v.skill_desc);
    const id = Number(r.lastInsertRowid);
    db.prepare('INSERT INTO stage_events (candidate_id, stage) VALUES (?, ?)').run(id, first.name);
    db.prepare("UPDATE requisitions SET status = 'In-Progress' WHERE id = ? AND status = 'New'").run(v.reqId);
    db.exec('COMMIT');
    return get(id);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}


// Saves a batch of AI-sourced candidates (KAN-18) for an active requisition in one transaction.
// Each item: { name, skill_desc, source_channel, data_quality, data_class } and optionally (KAN-21)
// { applied_at, events: [{ stage, entered_at, exited_at, outcome, feedback }], rejection: { stage, reason_code, rejected_at } }
// to place the candidate part-way through the flow; without events it starts at the first step.
export function createGenerated(reqId, items) {
  const req = reqs.get(reqId);
  if (!req) throw new reqs.ValidationError({ req_id: 'Requisition not found' });
  if (!ACTIVE.includes(req.status)) throw new reqs.ValidationError({ req_id: `Candidates can only be added to an active requisition (this one is ${req.status})` });
  const first = sla.get().steps[0];
  if (!first) throw badRequest('No SLA target steps are defined. Configure them under Settings > Sourcing > SLA Targets first.');
  const id = reqs.parseId(reqId);
  const insC = db.prepare("INSERT INTO candidates (req_id, source_channel, name, skill_desc, data_quality, data_class, applied_at) VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ','now')))");
  const insE = db.prepare('INSERT INTO stage_events (candidate_id, stage) VALUES (?, ?)');
  const insH = db.prepare('INSERT INTO stage_events (candidate_id, stage, entered_at, exited_at, outcome, feedback, baseline_sla_days, current_sla_days, sla_delay_days) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insR = db.prepare('INSERT INTO rejections (candidate_id, stage, reason_code, reason_cd, rejected_at) VALUES (?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  try {
    const ids = items.map((i) => {
      const cid = Number(insC.run(id, i.source_channel, i.name, i.skill_desc, i.data_quality, i.data_class, i.applied_at ?? null).lastInsertRowid);
      if (i.events?.length) {
        for (const e of i.events) {
          const m = e.exited_at ? sla.metrics(sla.baselineOf(e.stage), e.entered_at, e.exited_at) : {};
          insH.run(cid, e.stage, e.entered_at, e.exited_at ?? null, e.outcome ?? null, e.feedback ?? null, m.baseline_sla_days ?? null, m.current_sla_days ?? null, m.sla_delay_days ?? null);
        }
        if (i.rejection) insR.run(cid, i.rejection.stage, i.rejection.reason_code, reasons.classify(i.rejection.reason_code), i.rejection.rejected_at);
      } else insE.run(cid, first.name);
      return cid;
    });
    db.prepare("UPDATE requisitions SET status = 'In-Progress' WHERE id = ? AND status = 'New'").run(id);
    db.exec('COMMIT');
    return ids.map(get);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// --- Candidate actions (KAN-17) -------------------------------------------------------------

const parseCandId = (v) => {
  const m = /^(?:CAND-)?(\d+)$/i.exec(String(v));
  return m ? Number(m[1]) : null;
};

// Linear flow: each main step followed by its sub-steps, in order.
const flowNames = () => sla.get().steps.flatMap((s) => [s.name, ...s.substeps.map((c) => c.name)]);

// Where a candidate at `stage` may go: the next MAIN step. Sub-steps (e.g. "Core L1 Rejection") are
// terminal rejection steps, entered only by rejecting.
export function targets(stage) {
  const steps = sla.get().steps;
  const i = steps.findIndex((s) => s.name === stage || s.substeps.some((c) => c.name === stage));
  if (i === -1) return null;
  const main = steps[i].name === stage;
  return { next: steps[i + 1]?.name, substeps: main ? steps[i].substeps.map((c) => c.name) : [] };
}

// Candidate with its stage history and, if rejected, the rejection record.
export function detail(candidateId) {
  const id = parseCandId(candidateId);
  const c = id === null ? null : get(id);
  if (!c) return null;
  const history = db.prepare('SELECT stage, entered_at, exited_at, outcome, feedback, baseline_sla_days, current_sla_days, sla_delay_days FROM stage_events WHERE candidate_id = ? ORDER BY id').all(id)
    .map((e) => ({ stage: e.stage, entered_at: e.entered_at, exited_at: e.exited_at, outcome: e.outcome, feedback: e.feedback,
      baseline_sla_days: e.baseline_sla_days, current_sla_days: e.current_sla_days, sla_delay_days: e.sla_delay_days }));
  const rej = db.prepare('SELECT stage, reason_code, reason_cd, rejected_at FROM rejections WHERE candidate_id = ? ORDER BY id DESC LIMIT 1').get(id);
  const comments = db.prepare('SELECT stage, comment, created_at FROM candidate_comments WHERE candidate_id = ? ORDER BY id').all(id);
  return { ...c, history, interviews: interviews.forCandidate(id), comments, rejection: rej ? { stage: rej.stage, reason_code: rej.reason_code, reason_cd: rej.reason_cd, reason_label: reasons.labelOf(rej.reason_cd), rejected_at: rej.rejected_at } : null };
}

// Loads an actionable candidate (active, on an active requisition) and validates the feedback.
function prepareAction(candidateId, body) {
  const id = parseCandId(candidateId);
  const c = id === null ? null : get(id);
  if (!c) return null;
  const feedback = typeof body?.feedback === 'string' ? body.feedback.trim() : '';
  if (!feedback) throw new reqs.ValidationError({ feedback: 'Descriptive feedback is required' });
  if (feedback.length > 2000) throw new reqs.ValidationError({ feedback: 'Feedback must be at most 2000 characters' });
  if (c.status !== 'Active') throw badRequest('This candidate has already been rejected');
  const req = reqs.get(c.req_id);
  if (!req || !ACTIVE.includes(req.status)) throw badRequest(`The requisition is ${req?.status ?? 'missing'}; candidates can no longer be moved`);
  return { id, c, feedback };
}

// Closes the candidate's current stage now, saving the baseline SLA, the time actually taken and any delay (KAN-24).
function closeStage(candidateId, outcome, feedback) {
  const cur = db.prepare('SELECT id, stage, entered_at FROM stage_events WHERE candidate_id = ? ORDER BY id DESC LIMIT 1').get(candidateId);
  const exited = new Date().toISOString();
  const m = sla.metrics(sla.baselineOf(cur.stage), cur.entered_at, exited);
  db.prepare('UPDATE stage_events SET exited_at = ?, outcome = ?, feedback = ?, baseline_sla_days = ?, current_sla_days = ?, sla_delay_days = ? WHERE id = ?')
    .run(exited, outcome, feedback, m.baseline_sla_days, m.current_sla_days, m.sla_delay_days, cur.id);
}

// Approves the current stage and starts the next one (current time for both timestamps).
export function advance(candidateId, body) {
  const p = prepareAction(candidateId, body);
  if (!p) return null;
  const t = targets(p.c.stage);
  if (!t) throw badRequest(`Stage "${p.c.stage}" is no longer part of the SLA targets flow`);
  const next = t.next;
  if (!next) throw badRequest(`"${p.c.stage}" is the final stage; there is no next step`);
  const roleFamily = reqs.get(p.c.req_id)?.role_family;

  db.exec('BEGIN');
  try {
    // KAN-41: moving to an interview step needs an available interviewer of the right type and a time slot, booked together with the move
    interviews.book({ candidateId: p.id, roleFamily, stage: next, interviewerId: body?.interviewer_id, date: body?.interview_date, from: body?.interview_from, to: body?.interview_to });
    closeStage(p.id, 'Approved', p.feedback);
    db.prepare('INSERT INTO stage_events (candidate_id, stage) VALUES (?, ?)').run(p.id, next);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return detail(p.id);
}

// Who can interview the candidate at the next step, for a slot ({ date, from, to }); also says whether an interviewer is needed at all.
export function interviewOptions(candidateId, slot = {}) {
  const id = parseCandId(candidateId);
  const c = id === null ? null : get(id);
  if (!c) return null;
  const next = targets(c.stage)?.next ?? null;
  return { stage: c.stage, ...interviews.options({ roleFamily: reqs.get(c.req_id)?.role_family, stage: next, date: slot.date, from: slot.from, to: slot.to }), from_stage: c.stage };
}

// Saves interview comments on the candidate without moving them (used when no interviewer is available, so the candidate cannot move on yet).
export function saveComments(candidateId, body) {
  const p = prepareAction(candidateId, body);
  if (!p) return null;
  db.prepare('INSERT INTO candidate_comments (candidate_id, stage, comment) VALUES (?, ?, ?)').run(p.id, p.c.stage, p.feedback);
  return detail(p.id);
}

// Closes the current stage as Rejected and records the rejection with the feedback as its reason.
export function reject(candidateId, body) {
  const p = prepareAction(candidateId, body);
  if (!p) return null;
  const reasonCd = reasons.resolve(body?.reason_cd, p.feedback); // the chosen reject reason code, else the one the feedback matches
  db.exec('BEGIN');
  try {
    closeStage(p.id, 'Rejected', p.feedback);
    db.prepare('INSERT INTO rejections (candidate_id, stage, reason_code, reason_cd) VALUES (?, ?, ?, ?)').run(p.id, p.c.stage, p.feedback, reasonCd);
    // Show the candidate in the stage's rejection step; the process ends there (no SLA).
    const rejStep = targets(p.c.stage)?.substeps[0];
    if (rejStep) db.prepare("INSERT INTO stage_events (candidate_id, stage, exited_at, outcome) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'Rejected')").run(p.id, rejStep);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return detail(p.id);
}
