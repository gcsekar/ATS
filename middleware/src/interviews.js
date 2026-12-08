// Scheduling an interview when a candidate moves to an interview step (KAN-41).
//
// Which interviewers may be chosen depends on the requisition's type and the step the candidate is moving TO:
//   Engineering requisition:      Core Skill Interview [L1] / [L2]               -> Engineering interviewers
//                                 Level 1 Screening (TA), Leadership / Soft skills -> Non-Engineering interviewers
//   Non-Engineering requisition:  Level 1 Screening (TA) through Leadership / Soft skills -> Non-Engineering interviewers
// Other steps (Offer Extended, Offer Accepted, ...) need no interviewer. Only interviewers who are available for the chosen slot can be chosen:
// not on a weekend or US holiday, not inside an unavailability window, not already booked, and inside the 8:00 AM - 5:00 PM (Pacific) working day.
import { db } from './db.js';
import { ValidationError } from './requisitions.js';
import { holidayName, isWeekend, parseId, WORKDAY_START, WORKDAY_END } from './interviewers.js';

const SCREEN = /level\s*1\s*screening/i, CORE = /core\s+skill\s+interview/i, LEADERSHIP = /leadership|soft\s+skills/i;

// 'Engineering' | 'Non-Engineering' | null (no interviewer needed) for a requisition's role family and the step being moved to.
export function interviewTypeFor(roleFamily, stage) {
  if (!stage || !(SCREEN.test(stage) || CORE.test(stage) || LEADERSHIP.test(stage))) return null;
  if (roleFamily === 'Engineering') return CORE.test(stage) ? 'Engineering' : 'Non-Engineering';
  return 'Non-Engineering';
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

// null when the slot is acceptable, otherwise why not. A slot is a date and a from / to time, on one day.
export function slotProblem(date, from, to) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return { field: 'interview_date', message: 'interview_date must be a date like 2026-12-14' };
  if (typeof from !== 'string' || !TIME.test(from) || !['00', '30'].includes(from.slice(3))) return { field: 'interview_from', message: 'interview_from must be a time on the hour or half hour, like 10:00' };
  if (typeof to !== 'string' || !TIME.test(to) || !['00', '30'].includes(to.slice(3))) return { field: 'interview_to', message: 'interview_to must be a time on the hour or half hour, like 11:00' };
  if (to <= from) return { field: 'interview_to', message: 'the interview must end after it starts' };
  if (from < WORKDAY_START || to > WORKDAY_END) return { field: 'interview_from', message: 'interviews are between 8:00 AM and 5:00 PM Pacific time' };
  if (isWeekend(date)) return { field: 'interview_date', message: 'interviewers are not available on weekends' };
  const holiday = holidayName(date);
  if (holiday) return { field: 'interview_date', message: `interviewers are not available on ${holiday}` };
  return null;
}

// Interviewers of a type who are free for the slot. `except` is a candidate whose own booking for the step does not count (not used when moving forward).
export function availableInterviewers(type, date, from, to) {
  const start = `${date}T${from}`, end = `${date}T${to}`;
  return db.prepare('SELECT * FROM interviewers WHERE interview_type = ? ORDER BY id').all(type).filter((i) =>
    !db.prepare('SELECT 1 FROM interviewer_unavailability WHERE interviewer_id = ? AND unavailable_from < ? AND unavailable_to > ?').get(i.id, end, start)
    && !db.prepare('SELECT 1 FROM interviews WHERE interviewer_id = ? AND starts_at < ? AND ends_at > ?').get(i.id, end, start));
}

const toInterviewer = (r) => ({ interviewer_id: `INT-${String(r.id).padStart(4, '0')}`, name: r.name, interview_type: r.interview_type });

// What the screen needs when a candidate is about to move to `stage`: whether an interviewer is needed, of which type, and who is free for the slot.
export function options({ roleFamily, stage, date, from, to }) {
  const type = interviewTypeFor(roleFamily, stage);
  if (!type) return { required: false, stage, interviewer_type: null, interviewers: [], interviewers_of_type: 0, problem: null };
  const total = db.prepare('SELECT COUNT(*) AS n FROM interviewers WHERE interview_type = ?').get(type).n;
  const bad = slotProblem(date, from, to);
  const free = bad ? [] : availableInterviewers(type, date, from, to).map(toInterviewer);
  return { required: true, stage, interviewer_type: type, interviewers: free, interviewers_of_type: total, problem: bad?.message ?? null };
}

// Books the interview for a candidate moving to `stage`. Call inside the caller's transaction. Returns the booking.
export function book({ candidateId, roleFamily, stage, interviewerId, date, from, to }) {
  const type = interviewTypeFor(roleFamily, stage);
  if (!type) return null;
  const errors = {};
  const bad = slotProblem(date, from, to);
  if (bad) errors[bad.field] = bad.message;
  const id = parseId(interviewerId);
  const who = id === null ? undefined : db.prepare('SELECT * FROM interviewers WHERE id = ?').get(id);
  if (!interviewerId) errors.interviewer_id = `Choose an ${type} interviewer for ${stage}`;
  else if (!who) errors.interviewer_id = 'interviewer not found';
  else if (who.interview_type !== type) errors.interviewer_id = `${stage} needs a ${type} interviewer; ${who.name} is ${who.interview_type}`;
  else if (!bad && !availableInterviewers(type, date, from, to).some((i) => i.id === who.id)) errors.interviewer_id = `${who.name} is not available on ${date} from ${from} to ${to}`;
  if (Object.keys(errors).length) throw new ValidationError(errors);
  const r = db.prepare('INSERT INTO interviews (candidate_id, stage, interviewer_id, interviewer_name, interview_type, starts_at, ends_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(candidateId, stage, who.id, who.name, who.interview_type, `${date}T${from}`, `${date}T${to}`);
  return { id: Number(r.lastInsertRowid) };
}

export const forCandidate = (candidateId) => db.prepare('SELECT * FROM interviews WHERE candidate_id = ? ORDER BY starts_at, id').all(candidateId)
  .map((r) => ({ stage: r.stage, interviewer_id: `INT-${String(r.interviewer_id).padStart(4, '0')}`, interviewer_name: r.interviewer_name, interview_type: r.interview_type, starts_at: r.starts_at, ends_at: r.ends_at }));
