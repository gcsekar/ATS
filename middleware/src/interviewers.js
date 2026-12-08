// Interviewers and their availability (KAN-38).
//
// An interviewer has an auto-generated id (INT-0001), a name and an interview type (Engineering / Non-Engineering). Availability is kept as
// "unavailable from / to" windows (date and time). Every interviewer is assumed to be based in the USA and to be unavailable on weekends and on
// standard US (federal) holidays; those are rules, not stored windows. Times are wall-clock times (no time zone), as entered.
import { db } from './db.js';
import { ValidationError } from './requisitions.js';

export const TYPES = ['Engineering', 'Non-Engineering'];
const MAX_NAME = 100;
const DAY = 86400000;

// ---------- US federal holidays ----------

const utc = (y, m, d) => new Date(Date.UTC(y, m - 1, d));
const iso = (dt) => dt.toISOString().slice(0, 10);
const nthWeekday = (y, m, weekday, n) => { // n-th (1-based) weekday of a month; weekday 0 = Sunday
  const first = utc(y, m, 1).getUTCDay();
  return utc(y, m, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7);
};
const lastWeekday = (y, m, weekday) => {
  const last = utc(y, m + 1, 0);
  return utc(y, m, last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7));
};
// A holiday on a Saturday is observed on the Friday before, on a Sunday on the Monday after.
const observed = (dt) => (dt.getUTCDay() === 6 ? new Date(dt.getTime() - DAY) : dt.getUTCDay() === 0 ? new Date(dt.getTime() + DAY) : dt);

// [{ date: 'YYYY-MM-DD', name }] observed in a year, sorted by date.
export function usHolidays(year) {
  const out = [];
  const fixed = (y, m, d, name) => { const dt = utc(y, m, d), obs = observed(dt); out.push({ date: iso(obs), name: obs.getTime() === dt.getTime() ? name : `${name} (observed)` }); };
  fixed(year, 1, 1, "New Year's Day");
  fixed(year + 1, 1, 1, "New Year's Day"); // observed on Dec 31 when Jan 1 is a Saturday
  out.push({ date: iso(nthWeekday(year, 1, 1, 3)), name: 'Martin Luther King Jr. Day' });
  out.push({ date: iso(nthWeekday(year, 2, 1, 3)), name: "Presidents' Day" });
  out.push({ date: iso(lastWeekday(year, 5, 1)), name: 'Memorial Day' });
  fixed(year, 6, 19, 'Juneteenth');
  fixed(year, 7, 4, 'Independence Day');
  out.push({ date: iso(nthWeekday(year, 9, 1, 1)), name: 'Labor Day' });
  out.push({ date: iso(nthWeekday(year, 10, 1, 2)), name: 'Columbus Day' });
  fixed(year, 11, 11, 'Veterans Day');
  out.push({ date: iso(nthWeekday(year, 11, 4, 4)), name: 'Thanksgiving Day' });
  fixed(year, 12, 25, 'Christmas Day');
  return out.filter((h) => h.date.startsWith(`${year}-`)).sort((a, b) => a.date.localeCompare(b.date));
}

// Keep the holiday table filled for a few years either side of today, so the agents (Python) read the same dates.
export function fillHolidays(around = new Date().getUTCFullYear()) {
  const ins = db.prepare('INSERT OR IGNORE INTO us_holidays (date, name) VALUES (?, ?)');
  for (let y = around - 2; y <= around + 5; y++) for (const h of usHolidays(y)) ins.run(h.date, h.name);
}
fillHolidays();

export const holidayName = (date) => usHolidays(Number(date.slice(0, 4))).find((h) => h.date === date)?.name ?? null;
export const isWeekend = (date) => [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());

// ---------- interviewers ----------

const label = (id) => `INT-${String(id).padStart(4, '0')}`;
export const parseId = (v) => { const m = /^(?:INT-)?(\d+)$/i.exec(String(v)); return m ? Number(m[1]) : null; };
const toApi = (r) => r && { interviewer_id: label(r.id), name: r.name, interview_type: r.interview_type };
const row = (id) => (id === null ? undefined : db.prepare('SELECT * FROM interviewers WHERE id = ?').get(id));

export function list({ type, q } = {}) {
  const term = typeof q === 'string' ? q.trim().toLowerCase() : '';
  return db.prepare('SELECT * FROM interviewers ORDER BY id').all()
    .filter((r) => (!type || r.interview_type === type) && (!term || r.name.toLowerCase().includes(term) || label(r.id).toLowerCase().includes(term) || String(r.id) === term))
    .map(toApi);
}

export function get(id) { return toApi(row(parseId(id))); }

function validate(body = {}) {
  const errors = {};
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) errors.name = 'name is required';
  else if (name.length > MAX_NAME) errors.name = `name must be at most ${MAX_NAME} characters`;
  if (!TYPES.includes(body.interview_type)) errors.interview_type = `interview_type must be one of: ${TYPES.join(', ')}`;
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return { name, interview_type: body.interview_type };
}

export function create(body) {
  const v = validate(body);
  const r = db.prepare('INSERT INTO interviewers (name, interview_type) VALUES (?, ?)').run(v.name, v.interview_type);
  return get(r.lastInsertRowid);
}

export function update(id, body) {
  const cur = row(parseId(id));
  if (!cur) return null;
  const v = validate({ name: cur.name, interview_type: cur.interview_type, ...body });
  db.prepare('UPDATE interviewers SET name = ?, interview_type = ? WHERE id = ?').run(v.name, v.interview_type, cur.id);
  return get(cur.id);
}

// Deletes the interviewer together with their unavailability windows.
export function remove(id) {
  const cur = row(parseId(id));
  if (!cur) return false;
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM interviewer_unavailability WHERE interviewer_id = ?').run(cur.id);
    db.prepare('DELETE FROM interviewers WHERE id = ?').run(cur.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return true;
}

// Deletes every interviewer together with all unavailability windows. Returns how many interviewers were deleted.
export function removeAll() {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM interviewer_unavailability').run();
    const n = Number(db.prepare('DELETE FROM interviewers').run().changes);
    db.exec('COMMIT');
    return n;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---------- unavailability windows ----------

const toWindow = (r) => r && { id: r.id, interviewer_id: label(r.interviewer_id), unavailable_from: r.unavailable_from, unavailable_to: r.unavailable_to };

// 'YYYY-MM-DDTHH:MM' (seconds are dropped); null when it is not a real date and time.
function normalize(v) {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(v.trim()) : null;
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || h > 23 || mi > 59) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
}

function validateWindow(interviewerId, body = {}, exceptId = null) {
  const errors = {};
  const from = normalize(body.unavailable_from), to = normalize(body.unavailable_to);
  if (!from) errors.unavailable_from = 'unavailable_from must be a date and time like 2026-12-21T09:00';
  if (!to) errors.unavailable_to = 'unavailable_to must be a date and time like 2026-12-23T17:00';
  if (from && to && to <= from) errors.unavailable_to = 'unavailable_to must be after unavailable_from';
  if (!Object.keys(errors).length) {
    const clash = db.prepare('SELECT * FROM interviewer_unavailability WHERE interviewer_id = ? AND id != ? AND unavailable_from < ? AND unavailable_to > ?').get(interviewerId, exceptId ?? -1, to, from);
    if (clash) errors.unavailable_from = `overlaps an existing window (${clash.unavailable_from} to ${clash.unavailable_to}); change that one instead`;
  }
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return { from, to };
}

export function listWindows(interviewerId) {
  const id = parseId(interviewerId);
  if (!row(id)) return null;
  return db.prepare('SELECT * FROM interviewer_unavailability WHERE interviewer_id = ? ORDER BY unavailable_from').all(id).map(toWindow);
}

export function addWindow(interviewerId, body) {
  const id = parseId(interviewerId);
  if (!row(id)) return null;
  const v = validateWindow(id, body);
  const r = db.prepare('INSERT INTO interviewer_unavailability (interviewer_id, unavailable_from, unavailable_to) VALUES (?, ?, ?)').run(id, v.from, v.to);
  return toWindow(db.prepare('SELECT * FROM interviewer_unavailability WHERE id = ?').get(r.lastInsertRowid));
}

const windowRow = (interviewerId, windowId) => db.prepare('SELECT * FROM interviewer_unavailability WHERE interviewer_id = ? AND id = ?').get(parseId(interviewerId), Number(windowId));

export function updateWindow(interviewerId, windowId, body) {
  const cur = windowRow(interviewerId, windowId);
  if (!cur) return null;
  const v = validateWindow(cur.interviewer_id, { unavailable_from: cur.unavailable_from, unavailable_to: cur.unavailable_to, ...body }, cur.id);
  db.prepare('UPDATE interviewer_unavailability SET unavailable_from = ?, unavailable_to = ? WHERE id = ?').run(v.from, v.to, cur.id);
  return toWindow(db.prepare('SELECT * FROM interviewer_unavailability WHERE id = ?').get(cur.id));
}

export function removeWindow(interviewerId, windowId) {
  const cur = windowRow(interviewerId, windowId);
  if (!cur) return false;
  db.prepare('DELETE FROM interviewer_unavailability WHERE id = ?').run(cur.id);
  return true;
}

// ---------- availability ----------

// The working day is 8:00 AM to 5:00 PM Pacific time (the times offered when entering availability).
export const WORKDAY_START = '08:00', WORKDAY_END = '17:00';

// The day-by-day picture for an interviewer from a date: 'weekend', 'holiday', 'unavailable' (a window covers the whole working day),
// 'partly' (a window covers part of the day) or 'available'.
export function calendar(interviewerId, from, days = 28) {
  const id = parseId(interviewerId);
  if (!row(id)) return null;
  const start = typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from) && !Number.isNaN(Date.parse(from)) ? from : iso(new Date());
  const n = Math.min(Math.max(Number.isInteger(days) ? days : 28, 1), 366);
  const windows = db.prepare('SELECT * FROM interviewer_unavailability WHERE interviewer_id = ? ORDER BY unavailable_from').all(id);
  const out = [];
  for (let i = 0; i < n; i++) {
    const date = iso(new Date(new Date(`${start}T00:00:00Z`).getTime() + i * DAY));
    const dayStart = `${date}T00:00`, dayEnd = `${iso(new Date(new Date(`${date}T00:00:00Z`).getTime() + DAY))}T00:00`;
    const hits = windows.filter((w) => w.unavailable_from < dayEnd && w.unavailable_to > dayStart);
    const covers = hits.some((w) => w.unavailable_from <= `${date}T${WORKDAY_START}` && w.unavailable_to >= `${date}T${WORKDAY_END}`);
    const holiday = holidayName(date);
    const status = isWeekend(date) ? 'weekend' : holiday ? 'holiday' : covers ? 'unavailable' : hits.length ? 'partly' : 'available';
    out.push({ date, weekday: new Date(`${date}T00:00:00Z`).getUTCDay(), status, holiday, windows: hits.map(toWindow) });
  }
  return out;
}

// Whether an interviewer can interview at a date and time: not on a weekend or US holiday, and not inside an unavailable window.
export function isAvailable(interviewerId, at) {
  const id = parseId(interviewerId);
  const when = normalize(at);
  if (!row(id) || !when) return null;
  const date = when.slice(0, 10);
  if (isWeekend(date) || holidayName(date)) return false;
  return !db.prepare('SELECT 1 FROM interviewer_unavailability WHERE interviewer_id = ? AND unavailable_from <= ? AND unavailable_to > ?').get(id, when, when);
}

// ---------- generating a list of interviewers (KAN-39) ----------
// Makes up interviewers (names and an interview type) so the screens and the agents have data to work with. Like the generated requisition
// history it needs no model. All interviewers are assumed to be based in the USA on Pacific time (PST), the same as for availability.

export const GENERATE_DEFAULTS = { count: 50, engineering_pct: 30 };
export const MAX_GENERATE = 500;

const FIRST_NAMES = ['Aaron', 'Abigail', 'Adrian', 'Alicia', 'Andre', 'Angela', 'Arjun', 'Brandon', 'Brianna', 'Caleb', 'Carmen', 'Chloe', 'Daniel', 'Dana', 'Derek', 'Elena', 'Ethan', 'Fatima', 'Gabriel', 'Grace',
  'Hannah', 'Hector', 'Isabel', 'Jamal', 'Jasmine', 'Javier', 'Jordan', 'Kayla', 'Kevin', 'Laura', 'Liam', 'Lucas', 'Maya', 'Marcus', 'Mei', 'Miguel', 'Nadia', 'Nathan', 'Olivia', 'Omar',
  'Paige', 'Priya', 'Rachel', 'Ravi', 'Samuel', 'Sofia', 'Tamara', 'Tariq', 'Tyler', 'Valerie', 'Victor', 'Wendy', 'Xavier', 'Yusuf', 'Zara'];
const LAST_NAMES = ['Adams', 'Alvarez', 'Anderson', 'Bailey', 'Brooks', 'Campbell', 'Carter', 'Chen', 'Coleman', 'Cruz', 'Davis', 'Diaz', 'Edwards', 'Evans', 'Fischer', 'Flores', 'Foster', 'Garcia', 'Gonzalez', 'Gray',
  'Green', 'Hall', 'Harris', 'Hayes', 'Hernandez', 'Hughes', 'Jackson', 'Jenkins', 'Johnson', 'Kelly', 'Khan', 'Kim', 'Lee', 'Lopez', 'Martinez', 'Mitchell', 'Moore', 'Morgan', 'Murphy', 'Nguyen',
  'Okafor', 'Ortiz', 'Parker', 'Patel', 'Perez', 'Peterson', 'Reed', 'Reyes', 'Rivera', 'Robinson', 'Sanchez', 'Santos', 'Sharma', 'Singh', 'Taylor', 'Thompson', 'Turner', 'Walker', 'Watson', 'Young'];

export function validateGenerate(body = {}) {
  const errors = {};
  const num = (k, lo, hi) => {
    const v = body[k] === undefined ? GENERATE_DEFAULTS[k] : body[k];
    if (!Number.isInteger(v) || v < lo || v > hi) errors[k] = `${k} must be a whole number from ${lo} to ${hi}`;
    return v;
  };
  const count = num('count', 1, MAX_GENERATE);
  const engineering_pct = num('engineering_pct', 0, 100);
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return { count, engineering_pct };
}

export function generate(body, rnd = Math.random) {
  const { count, engineering_pct } = validateGenerate(body);
  const engineering = Math.round((count * engineering_pct) / 100);
  const types = Array.from({ length: count }, (_, i) => (i < engineering ? 'Engineering' : 'Non-Engineering'));
  for (let i = types.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [types[i], types[j]] = [types[j], types[i]]; } // mix the types
  const taken = new Set(db.prepare('SELECT name FROM interviewers').all().map((r) => r.name.toLowerCase()));
  const pick = (a) => a[Math.floor(rnd() * a.length) % a.length];
  const ins = db.prepare('INSERT INTO interviewers (name, interview_type) VALUES (?, ?)');
  const created = [];
  db.exec('BEGIN');
  try {
    for (const type of types) {
      let name = '', tries = 0;
      do {
        name = `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}`;
        if (++tries > 50) name = `${name} ${String.fromCharCode(65 + Math.floor(rnd() * 26))}.`; // the pool is large; a middle initial keeps names unique if it runs dry
      } while (taken.has(name.toLowerCase()) && tries < 200);
      taken.add(name.toLowerCase());
      created.push(toApi(db.prepare('SELECT * FROM interviewers WHERE id = ?').get(ins.run(name, type).lastInsertRowid)));
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { created: created.length, engineering: engineering, non_engineering: count - engineering, timezone: 'US Pacific (PST)', interviewers: created };
}

// ---------- generating availability for all interviewers (KAN-40) ----------
// Simulates when interviewers are away so the agents have availability to analyse. Two knobs:
//  - Blocked weekday (optional): one weekday per week on which nobody is available, for example Monday when everyone is busy.
//  - PTO days: every interviewer gets this many days off (all-day windows) on working days within the next 4 weeks.
//  - Force availability: for each interview type, the share of its interviewers available on each working day (5% to 100%). 100% means no
//    extra constraint; 30% simulates a type that is very busy. Days off already given as PTO count towards the day's unavailable people.
// Weekends and US holidays are skipped (nobody is available anyway).

export const AVAILABILITY_DEFAULTS = { pto_days: 1, engineering_availability_pct: 30, non_engineering_availability_pct: 50, blocked_weekday: null, replace: true };
export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
export const PERIOD_DAYS = 28;
export const MAX_PTO_DAYS = 20;

export function validateAvailability(body = {}) {
  const errors = {};
  const int = (k, lo, hi) => {
    const v = body[k] === undefined ? AVAILABILITY_DEFAULTS[k] : body[k];
    if (!Number.isInteger(v) || v < lo || v > hi) errors[k] = `${k} must be a whole number from ${lo} to ${hi}`;
    return v;
  };
  const pto_days = int('pto_days', 0, MAX_PTO_DAYS);
  const engineering_availability_pct = int('engineering_availability_pct', 5, 100);
  const non_engineering_availability_pct = int('non_engineering_availability_pct', 5, 100);
  const replace = body.replace === undefined ? AVAILABILITY_DEFAULTS.replace : body.replace;
  if (typeof replace !== 'boolean') errors.replace = 'replace must be true or false';
  const blocked_weekday = body.blocked_weekday === undefined || body.blocked_weekday === '' ? null : body.blocked_weekday;
  if (blocked_weekday !== null && !WEEKDAYS.includes(blocked_weekday)) errors.blocked_weekday = `blocked_weekday must be empty or one of: ${WEEKDAYS.join(', ')}`;
  const from = body.from === undefined ? new Date().toISOString().slice(0, 10) : body.from;
  if (typeof from !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(from) || Number.isNaN(Date.parse(from))) errors.from = 'from must be a date like 2026-12-08';
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return { pto_days, engineering_availability_pct, non_engineering_availability_pct, blocked_weekday, replace, from };
}

const addDay = (date, n = 1) => iso(new Date(new Date(`${date}T00:00:00Z`).getTime() + n * DAY));

export function generateAvailability(body, rnd = Math.random) {
  const cfg = validateAvailability(body);
  const people = db.prepare('SELECT * FROM interviewers ORDER BY id').all();
  if (people.length === 0) throw new ValidationError({ interviewers: 'there are no interviewers; add or generate some first' });
  const start = cfg.from, end = addDay(start, PERIOD_DAYS); // the period is [start, end)
  const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const workdays = [];
  for (let i = 0; i < PERIOD_DAYS; i++) { const d = addDay(start, i); if (!isWeekend(d) && !holidayName(d)) workdays.push(d); }

  db.exec('BEGIN');
  try {
    const removed = cfg.replace
      ? Number(db.prepare('DELETE FROM interviewer_unavailability WHERE unavailable_from < ? AND unavailable_to > ?').run(`${end}T00:00`, `${start}T00:00`).changes)
      : 0;
    // days that already have an entry (only possible when not replacing): they cannot be given again and count as unavailable
    const away = new Map(people.map((p) => [p.id, new Set()]));
    for (const w of db.prepare('SELECT * FROM interviewer_unavailability WHERE unavailable_from < ? AND unavailable_to > ?').all(`${end}T00:00`, `${start}T00:00`)) {
      for (const d of workdays) if (w.unavailable_from < `${addDay(d)}T00:00` && w.unavailable_to > `${d}T00:00`) away.get(w.interviewer_id)?.add(d);
    }
    const existing = new Map([...away].map(([id, s]) => [id, new Set(s)]));
    const mine = new Map(people.map((p) => [p.id, new Set()])); // days given by this run

    // 0. the blocked weekday: on that day of every week nobody is available, so everyone is away
    const blockedDow = cfg.blocked_weekday ? WEEKDAYS.indexOf(cfg.blocked_weekday) + 1 : null; // getUTCDay(): Monday is 1
    const blockedDays = blockedDow ? workdays.filter((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === blockedDow) : [];
    let blocked = 0;
    for (const p of people) for (const d of blockedDays) if (!away.get(p.id).has(d)) { away.get(p.id).add(d); mine.get(p.id).add(d); blocked += 1; }
    // 1. PTO: each interviewer gets pto_days distinct working days
    let pto = 0;
    for (const p of people) {
      const free = shuffle(workdays.filter((d) => !away.get(p.id).has(d))).slice(0, cfg.pto_days);
      for (const d of free) { away.get(p.id).add(d); mine.get(p.id).add(d); pto += 1; }
    }
    // 2. Force availability: on each working day only the requested share of a type is available
    let forced = 0;
    const forcedCount = new Map(people.map((p) => [p.id, 0]));
    for (const [type, pct] of [['Engineering', cfg.engineering_availability_pct], ['Non-Engineering', cfg.non_engineering_availability_pct]]) {
      const group = people.filter((p) => p.interview_type === type);
      const target = Math.round((group.length * (100 - pct)) / 100); // how many of the type are away each day
      for (const d of workdays) {
        const extra = target - group.filter((p) => away.get(p.id).has(d)).length;
        if (extra <= 0) continue;
        // spread the extra days evenly: those who have been given the fewest so far go first (random among equals)
        const pool = shuffle(group.filter((p) => !away.get(p.id).has(d))).sort((a, b) => forcedCount.get(a.id) - forcedCount.get(b.id));
        for (const p of pool.slice(0, extra)) { away.get(p.id).add(d); mine.get(p.id).add(d); forcedCount.set(p.id, forcedCount.get(p.id) + 1); forced += 1; }
      }
    }
    // 3. store as all-day windows; consecutive calendar days become one window
    const ins = db.prepare('INSERT INTO interviewer_unavailability (interviewer_id, unavailable_from, unavailable_to) VALUES (?, ?, ?)');
    let windows = 0;
    for (const p of people) {
      const days = [...mine.get(p.id)].sort();
      for (let i = 0; i < days.length;) {
        let j = i;
        while (j + 1 < days.length && addDay(days[j]) === days[j + 1]) j += 1;
        ins.run(p.id, `${days[i]}T00:00`, `${addDay(days[j])}T00:00`);
        windows += 1;
        i = j + 1;
      }
    }
    db.exec('COMMIT');

    const by_type = {};
    for (const type of TYPES) {
      const group = people.filter((p) => p.interview_type === type);
      const perDay = workdays.map((d) => (group.length ? (100 * group.filter((p) => !away.get(p.id).has(d)).length) / group.length : null));
      by_type[type] = { interviewers: group.length, average_availability_pct: group.length && perDay.length ? Math.round((perDay.reduce((a, b) => a + b, 0) / perDay.length) * 10) / 10 : null };
    }
    return { period: { from: start, to: addDay(end, -1), working_days: workdays.length }, interviewers: people.length, windows_created: windows, pto_days_assigned: pto,
      forced_days_assigned: forced, blocked_weekday: cfg.blocked_weekday, blocked_days: blockedDays.length, windows_replaced: removed, kept_existing_days: [...existing.values()].reduce((a, s) => a + s.size, 0), by_type };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
