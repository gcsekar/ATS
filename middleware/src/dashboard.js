// Dashboard for hiring managers and recruiters (KAN-31): one data model (`view`) that the web app renders as several screens.
// "What happened" (the run) is kept apart from "how much to trust it" (validation); both come from the agent_insights
// the Python agents store, plus the live pipeline in stage_events. Nothing here calls a model.
import { createHash } from 'node:crypto';
import { db } from './db.js';
import { ValidationError, parseId } from './requisitions.js';

export const OWNERS = ['Hiring manager', 'Recruiter', 'Engineering lead', 'Talent ops', 'Sourcing lead'];
export const ACTION_STATUSES = ['Open', 'In progress', 'Done'];
export const DECISIONS = ['approve', 'correct', 'dismiss'];
export const MIN_GROUP = 5;            // rejection groups smaller than this are flagged as small samples
export const UNCLASSIFIED_TARGET = 5;  // percent
export const MIN_CROSS_SAMPLE = 30;    // per side, for a cross-finding to be shown
const DAY = 86400000;

db.exec(`
  CREATE TABLE IF NOT EXISTS dashboard_actions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    req_id      INTEGER NOT NULL REFERENCES requisitions(id),
    finding_key TEXT NOT NULL,
    title       TEXT NOT NULL,
    owner       TEXT NOT NULL,
    due_date    TEXT,
    status      TEXT NOT NULL DEFAULT 'Open',
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (req_id, finding_key)
  );
  CREATE TABLE IF NOT EXISTS review_decisions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    req_id     INTEGER NOT NULL REFERENCES requisitions(id),
    item_key   TEXT NOT NULL,
    decision   TEXT NOT NULL,
    note       TEXT,
    decided_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (req_id, item_key)
  );
  CREATE TABLE IF NOT EXISTS dashboard_snapshots (
    req_id      INTEGER NOT NULL,
    run_id      TEXT NOT NULL,
    stage       TEXT NOT NULL,
    median_days REAL,
    candidates  INTEGER NOT NULL,
    taken_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (req_id, run_id, stage)
  );
`);

const reqLabel = (id) => `REQ-${String(id).padStart(4, '0')}`;
const round1 = (x) => Math.round(x * 10) / 10;
const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const json = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };
const level = (c) => (c >= 0.8 ? 'High' : c >= 0.6 ? 'Medium' : 'Low');

// ---------- requisitions ----------

export const activeRequisitions = () => db.prepare(`SELECT id, title, status FROM requisitions WHERE is_history = 0 AND status IN ('New','In-Progress') ORDER BY id`).all()
  .map((r) => ({ req_id: reqLabel(r.id), title: r.title, status: r.status }));

// ---------- pipeline ----------

function pipeline(reqId, now) {
  const steps = db.prepare('SELECT name, sla_days FROM sla_steps WHERE parent_id IS NULL ORDER BY position, id').all();
  const rejectSteps = new Set(db.prepare('SELECT name FROM sla_steps WHERE parent_id IS NOT NULL').all().map((r) => r.name));
  const latest = db.prepare(`
    SELECT c.id, e.stage, e.entered_at, e.outcome FROM candidates c
    JOIN stage_events e ON e.id = (SELECT MAX(id) FROM stage_events WHERE candidate_id = c.id) WHERE c.req_id = ?`).all(reqId);
  const total = latest.length;
  const rejected = latest.filter((l) => l.outcome === 'Rejected' || rejectSteps.has(l.stage)).length;
  const live = latest.filter((l) => !(l.outcome === 'Rejected' || rejectSteps.has(l.stage)));
  const terminal = steps.length ? steps[steps.length - 1].name : null;
  const rows = steps.map((s) => {
    const here = live.filter((l) => l.stage === s.name);
    const days = here.map((l) => Math.max(0, (now - Date.parse(l.entered_at)) / DAY));
    const med = median(days);
    const isTerminal = s.name === terminal;
    const over = isTerminal ? [] : days.filter((d) => d > s.sla_days);
    let status = 'No candidates';
    if (isTerminal) status = here.length ? 'Complete' : 'No candidates';
    else if (here.length) status = med > s.sla_days ? 'Past target' : med >= s.sla_days * 0.8 ? 'At risk' : 'On track';
    return {
      stage: s.name, target_days: s.sla_days, candidates: here.length, median_days: med === null ? null : round1(med),
      past_target: over.length, avg_days_over: over.length ? round1(over.reduce((a, d) => a + d - s.sla_days, 0) / over.length) : 0,
      status, terminal: isTerminal,
    };
  });
  return { stages: rows, totals: { candidates: total, active: live.length - rows.filter((r) => r.terminal).reduce((a, r) => a + r.candidates, 0), rejected, hired: rows.find((r) => r.terminal)?.candidates ?? 0 } };
}

// Change in median days since the previous agent run; the first view of a run records its snapshot.
function withChange(reqId, runId, stages) {
  const ins = db.prepare('INSERT OR IGNORE INTO dashboard_snapshots (req_id, run_id, stage, median_days, candidates) VALUES (?, ?, ?, ?, ?)');
  for (const s of stages) ins.run(reqId, runId, s.stage, s.median_days, s.candidates);
  const prevRun = db.prepare('SELECT run_id FROM dashboard_snapshots WHERE req_id = ? AND run_id != ? ORDER BY taken_at DESC LIMIT 1').get(reqId, runId)?.run_id;
  const prev = prevRun ? new Map(db.prepare('SELECT stage, median_days FROM dashboard_snapshots WHERE req_id = ? AND run_id = ?').all(reqId, prevRun).map((r) => [r.stage, r.median_days])) : null;
  return stages.map((s) => {
    let change = null;
    if (prev && prev.get(s.stage) !== undefined && prev.get(s.stage) !== null && s.median_days !== null) change = round1(s.median_days - prev.get(s.stage));
    return { ...s, change_days: change };
  });
}

// ---------- rejections ----------

const CATEGORIES = [
  ['Accepted a counter-offer', /counter-?offer/i],
  ['Compensation', /compensation|salary|package|pay\b/i],
  ['Notice period / joining date', /notice period|joining date/i],
  ['Relocation / work mode', /relocat|remote|hybrid|work-mode/i],
  ['Role scope', /scope/i],
  ['Competing offer', /competing|growth path|another offer/i],
  ['Job description unclear', /job description|\bjd\b|vague|unrealistic/i],
  ['Poor-fit sourcing channel', /poor[- ]fit|sourced from a poor|wrong channel/i],
  ['Soft skills', /soft[- ]skill|communicat|interpersonal|ownership|stakeholder|articulat|collaborat|listen|people-management/i],
  ['Technical skills', /technical|system design|coding|problem-solving|skills|golang|technolog|demonstrate|exercise|depth|expertise/i],
];
export const classify = (text) => CATEGORIES.find(([, re]) => re.test(text ?? ''))?.[0] ?? 'Unclassified';

function rejections(reqId, windowDays, now) {
  const since = new Date(now - windowDays * DAY).toISOString();
  const rows = db.prepare(`SELECT r.id, r.stage, r.reason_code, r.rejected_at FROM rejections r JOIN candidates c ON c.id = r.candidate_id
                           WHERE c.req_id = ? AND r.rejected_at >= ? ORDER BY r.rejected_at DESC`).all(reqId, since).map((r) => ({ ...r, category: classify(r.reason_code) }));
  const counts = new Map();
  for (const r of rows) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
  const total = rows.length, unclassified = counts.get('Unclassified') ?? 0;
  counts.delete('Unclassified');
  let reasons = [...counts].map(([label, n]) => ({ label, count: n })).sort((a, b) => b.count - a.count);
  // Groups under MIN_GROUP stay visible but are marked as small samples; the unclassified share is always its own bar.
  reasons = reasons.map((r) => ({ ...r, small: r.count < MIN_GROUP }));
  if (unclassified) reasons.push({ label: 'Couldn’t categorize', count: unclassified, unclassified: true, small: unclassified < MIN_GROUP });
  reasons = reasons.map((r) => ({ ...r, percent: pct(r.count, total) }));
  const small = reasons.filter((r) => r.small);
  return {
    window_days: windowDays, total, reasons, small_groups: small.length,
    unclassified: { count: unclassified, percent: pct(unclassified, total), target_percent: UNCLASSIFIED_TARGET, flagged: total > 0 && pct(unclassified, total) > UNCLASSIFIED_TARGET },
    notice_timeliness: null, // decision-to-notice dates are not recorded yet
    _unclassified_rows: rows.filter((r) => r.category === 'Unclassified'),
  };
}

// ---------- agent insights ----------

function latestInsights(reqId) {
  const rows = db.prepare(`SELECT i.*, r.status AS run_status, r.finished_at, r.errors FROM agent_insights i JOIN agent_runs r ON r.run_id = i.run_id
                           WHERE json_extract(i.extensions, '$.req_id') = ? ORDER BY i.id DESC`).all(reqLabel(reqId));
  const seen = new Set();
  return rows.filter((r) => !seen.has(r.agent) && seen.add(r.agent)).map((r) => ({ ...r, extensions: json(r.extensions, {}), evidence: json(r.evidence, []), alternative: json(r.alternative, null) }));
}

function trustOf(insight, run) {
  if (!insight) return { level: 'Not checked', reason: 'No agent has analysed this requisition yet.' };
  const v = insight.extensions.validation;
  if (!v) return { level: 'Not checked', reason: 'This insight was not independently checked.' };
  if (v.error) return { level: 'Review needed', reason: 'The independent check could not run, so the findings are unverified.' };
  const issues = v.issues?.length ?? 0;
  if (v.supported === false) return { level: 'Review needed', reason: `${issues} ${issues === 1 ? 'claim was' : 'claims were'} flagged as not fully backed by the data.` };
  if (issues || run.status !== 'completed') return { level: 'Medium', reason: issues ? `${issues} ${issues === 1 ? 'point was' : 'points were'} flagged by the independent check.` : 'The run finished only partly.' };
  return { level: 'High', reason: 'Every claim was checked against the source data and none was flagged.' };
}

// ---------- findings (bottlenecks) ----------

const CAUSES = {
  stage_sla: { label: 'Stage running late', owner: 'Talent ops', action: 'Free up capacity at this stage: add reviewers or interviewers, or book recurring slots this week.' },
  stage_rejections: { label: 'High rejection rate', owner: 'Hiring manager', action: 'Review the screening criteria and the job description for this stage, and calibrate reviewers.' },
  rejection_reason: { label: 'A common reason for rejection', owner: 'Recruiter', action: 'Address the cause before the next candidates reach this stage.' },
  offer_decline_reason: { label: 'Candidates decline offers for a fixable reason', owner: 'Hiring manager', action: 'Address the top decline reason before the next offers go out, for example compensation bands or the joining-date conversation.' },
  offer_timing: { label: 'Offers are taking too long', owner: 'Hiring manager', action: 'Shorten offer approvals and follow up with candidates within a day of the offer.' },
  job_description: { label: 'Job description is unclear', owner: 'Hiring manager', action: 'Rewrite the job description with the must-have skills and level, then screen against it.' },
  candidate_profile: { label: 'Weak-fit profiles are advancing', owner: 'Recruiter', action: 'Tighten screening criteria before candidates reach interviews.' },
  sourcing_channel: { label: 'Candidates come from poorly matched channels', owner: 'Sourcing lead', action: 'Shift sourcing to channels that fit this role family and level.' },
};
const stageOwner = (stage) => (/interview|skill/i.test(stage) ? 'Engineering lead' : /offer/i.test(stage) ? 'Hiring manager' : /screen|profile/i.test(stage) ? 'Recruiter' : 'Talent ops');
const stageAction = (stage) => (/interview|skill/i.test(stage) ? 'Add an interviewer or move interview slots this week, and chase outstanding feedback.'
  : /offer/i.test(stage) ? 'Follow up with the candidate and the approver to close the open offer this week.'
  : /screen|profile/i.test(stage) ? 'Clear the review backlog: assign reviewers and set a same-day turnaround.'
  : CAUSES.stage_sla.action);
const SEV = { high: 3, medium: 2, low: 1 };

function findings(reqId, stages, insights, actions) {
  const out = [];
  const byStage = new Map(); // agent bottlenecks about a stage, folded into that stage's finding
  const extra = [];
  for (const ins of insights) {
    for (const b of ins.extensions.bottlenecks ?? []) {
      if (b.cause === 'stage_sla' && b.stage) byStage.set(b.stage, { ...b, agent: ins.agent, confidence: ins.confidence });
      else extra.push({ ...b, agent: ins.agent, confidence: ins.confidence });
    }
  }
  for (const s of stages.filter((x) => x.past_target > 0 && !x.terminal)) {
    const agent = byStage.get(s.stage);
    out.push({
      key: `${reqLabel(reqId)}:stage:${s.stage}`, cause: 'stage_sla', stage: s.stage, severity: s.median_days >= s.target_days * 1.5 ? 'high' : 'medium',
      title: `${s.stage} is slowing ${s.past_target} ${s.past_target === 1 ? 'candidate' : 'candidates'}`,
      body: `Median wait is ${s.median_days} days against a ${s.target_days}-day target.${agent ? ` ${agent.description}` : ''}`,
      impact: Math.round(s.past_target * s.avg_days_over * 10) / 10, impact_text: `${s.past_target} ${s.past_target === 1 ? 'candidate' : 'candidates'} × ${s.avg_days_over} days over target`,
      action: stageAction(s.stage), owner: stageOwner(s.stage), confidence: agent ? level(agent.confidence) : 'High',
      evidence: `Live stage timestamps for ${s.past_target} of ${s.candidates} candidates in this stage.${agent ? ` Also flagged by the ${agent.agent} agent.` : ''}`,
      data_points: s.candidates,
    });
  }
  for (const b of extra) {
    const c = CAUSES[b.cause] ?? { label: b.cause, owner: 'Talent ops', action: 'Review with the team.' };
    out.push({
      key: `${reqLabel(reqId)}:${b.cause}:${b.stage ?? ''}`, cause: b.cause, stage: b.stage ?? null, severity: b.severity ?? 'medium', title: c.label + (b.stage ? ` at ${b.stage}` : ''),
      body: b.description, impact: null, impact_text: 'Not measured in candidate-days yet', action: c.action, owner: c.owner, confidence: level(b.confidence),
      evidence: `Reported by the ${b.agent} agent from this requisition's candidates, notes and history.`, data_points: null,
    });
  }
  out.sort((a, b) => (b.impact ?? -1) - (a.impact ?? -1) || (SEV[b.severity] ?? 0) - (SEV[a.severity] ?? 0));
  const byKey = new Map(actions.map((a) => [a.finding_key, a]));
  return out.map((f) => ({ ...f, tracked: byKey.get(f.key) ?? null }));
}

// ---------- cross-findings ----------

function crossFindings(reqId, stages) {
  const family = db.prepare('SELECT role_family FROM requisitions WHERE id = ?').get(reqId)?.role_family;
  const q = db.prepare(`SELECT (e.sla_delay_days > 0) AS late, COUNT(*) AS n, SUM(e.outcome = 'Rejected') AS rej FROM stage_events e
    JOIN candidates c ON c.id = e.candidate_id JOIN requisitions r ON r.id = c.req_id
    WHERE e.stage = ? AND e.exited_at IS NOT NULL AND e.baseline_sla_days IS NOT NULL AND r.role_family = ? GROUP BY late`);
  const out = [];
  for (const s of stages.filter((x) => !x.terminal && x.past_target > 0).slice(0, 3)) {
    const rows = q.all(s.stage, family);
    const late = rows.find((r) => r.late === 1), ok = rows.find((r) => r.late === 0);
    if (!late || !ok || late.n < MIN_CROSS_SAMPLE || ok.n < MIN_CROSS_SAMPLE || late.rej + ok.rej < MIN_CROSS_SAMPLE) { out.push({ stage: s.stage, enough: false, text: `Not enough data yet to compare late and on-time candidates at ${s.stage}.` }); continue; }
    const a = late.rej / late.n, b = ok.rej / ok.n, ratio = b ? a / b : null;
    const how = ratio === null ? 'differently' : ratio >= 1.2 ? `${round1(ratio)}× the rate` : ratio <= 0.8 ? `${round1(1 / ratio)}× less often` : 'at about the same rate';
    out.push({ stage: s.stage, enough: true, text: `Candidates who waited past target at ${s.stage} were rejected ${how} (${pct(late.rej, late.n)}% of n = ${late.n} vs ${pct(ok.rej, ok.n)}% of n = ${ok.n}).` });
  }
  return out;
}

// ---------- review queue ----------

const itemKey = (kind, text) => `${kind}:${createHash('sha1').update(text).digest('hex').slice(0, 12)}`;

function reviewQueue(reqId, insights, unclassifiedRows) {
  const items = [];
  for (const ins of insights) for (const issue of ins.extensions.validation?.issues ?? []) items.push({ key: itemKey('claim', issue), kind: 'Flagged claim', agent: ins.agent, text: issue });
  for (const r of unclassifiedRows) items.push({ key: itemKey('rejection', `${r.id}`), kind: 'Rejection not categorised', agent: null, text: `Could not categorise a rejection at ${r.stage}. Quote: "${String(r.reason_code).slice(0, 200)}"` });
  const dec = new Map(db.prepare('SELECT item_key, decision FROM review_decisions WHERE req_id = ?').all(reqId).map((d) => [d.item_key, d.decision]));
  return items.map((i) => ({ ...i, decision: dec.get(i.key) ?? null }));
}

// ---------- the view ----------

export function view(reqLabelIn, { windowDays = 30, now = Date.now() } = {}) {
  const reqs = activeRequisitions();
  const id = parseId(reqLabelIn ?? reqs[0]?.req_id);
  const req = id === null ? null : db.prepare('SELECT * FROM requisitions WHERE id = ?').get(id);
  if (!req) return null;
  const win = windowDays === 90 ? 90 : 30;

  const insights = latestInsights(id);
  const lastRun = db.prepare('SELECT * FROM agent_runs ORDER BY started_at DESC LIMIT 1').get();
  const runErrors = json(lastRun?.errors, null) ?? [];
  const run = {
    run_id: lastRun?.run_id ?? null, status: !lastRun ? 'none' : lastRun.status === 'completed' ? 'complete' : lastRun.status === 'partial' ? 'partial' : lastRun.status,
    finished_at: lastRun?.finished_at ?? null,
    missing: runErrors.map((e) => ({ section: e.agent, error: e.error })),
    checks_ran: [...new Set(insights.filter((i) => i.extensions.validation).map((i) => `Independent claim check (${i.extensions.validation.model})`))],
  };
  const lead = insights[0] ?? null;
  const trust = trustOf(lead, { status: lastRun?.status });

  const pipe = pipeline(id, now);
  const stages = withChange(id, run.run_id ?? 'none', pipe.stages);
  const rej = rejections(id, win, now);
  const unclassifiedRows = rej._unclassified_rows;
  delete rej._unclassified_rows;
  const actions = db.prepare('SELECT * FROM dashboard_actions WHERE req_id = ? ORDER BY id').all(id);
  const fs = findings(id, stages, insights, actions);
  const queue = reviewQueue(id, insights, unclassifiedRows);

  const lastEvent = db.prepare(`SELECT MAX(COALESCE(e.exited_at, e.entered_at)) AS t FROM stage_events e JOIN candidates c ON c.id = e.candidate_id WHERE c.req_id = ?`).get(id)?.t ?? null;
  const v = lead?.extensions.validation;
  const checks = [];
  if (lead) {
    checks.push({ name: 'Claims backed by data', result: v ? (v.error ? 'Check could not run' : v.supported ? 'Yes' : 'No') : 'Not checked',
      detail: v?.error ? v.error : v ? `${v.issues?.length ?? 0} ${(v.issues?.length ?? 0) === 1 ? 'point' : 'points'} flagged by an independent reviewer (${v.model}).` : 'No independent check was run.', ok: v ? !v.error && v.supported && !(v.issues?.length) : null });
    checks.push({ name: 'Recommendation cites evidence', result: lead.evidence.length ? `${lead.evidence.length} items` : 'None', detail: 'Each insight lists the statistics, candidates or notes it rests on.', ok: lead.evidence.length > 0 });
  }
  checks.push({ name: 'Report completed without errors', result: run.status === 'complete' ? 'Yes' : run.status === 'none' ? 'No run yet' : run.status === 'partial' ? 'Partly' : 'No',
    detail: run.missing.length ? `Missing: ${run.missing.map((m) => m.section).join(', ')}.` : 'Every agent in the last run finished.', ok: run.status === 'complete' });
  checks.push({ name: 'Rejections we couldn’t categorize', result: `${rej.unclassified.percent}%`, detail: `Target is ${UNCLASSIFIED_TARGET}% or less (n = ${rej.total}).`, ok: !rej.unclassified.flagged });

  const gaps = [];
  if (rej.small_groups) gaps.push(`${rej.small_groups} rejection ${rej.small_groups === 1 ? 'reason has' : 'reasons have'} fewer than ${MIN_GROUP} candidates, so treat those counts as small samples.`);
  gaps.push('Time from rejection decision to candidate notice is not recorded yet, so notice timeliness is not shown.');
  if (!insights.length) gaps.push('No agent insight exists for this requisition yet, so only live pipeline numbers are shown.');
  if (run.missing.length) gaps.push(`Some sections are missing from the last run: ${run.missing.map((m) => m.section).join(', ')}.`);
  if (lastEvent && now - Date.parse(lastEvent) > 2 * DAY) gaps.push(`Pipeline data is ${Math.floor((now - Date.parse(lastEvent)) / DAY)} days old.`);
  if (pipe.totals.candidates < 30) gaps.push(`Results rest on ${pipe.totals.candidates} candidates, so small shifts can look large.`);

  return {
    requisitions: reqs, owners: OWNERS, action_statuses: ACTION_STATUSES,
    requisition: { req_id: reqLabel(id), title: req.title, level: req.level, status: req.status, role_family: req.role_family, target_close_days: req.target_close_days, num_roles: req.num_roles,
      opened_at: req.opened_at, days_open: Math.floor((now - Date.parse(req.opened_at)) / DAY) },
    header: { data_as_of: lastEvent, last_run_at: run.finished_at, run },
    trust, totals: { ...pipe.totals, stages_past_target: stages.filter((s) => s.status === 'Past target').length, open_actions: actions.filter((a) => a.status !== 'Done').length, rejections_in_window: rej.total },
    pipeline: stages,
    findings: fs,
    agent_insights: insights.map((i) => ({ agent: i.agent, recommendation: i.recommendation, confidence: level(i.confidence), alternative: i.alternative, evidence: i.evidence, run_id: i.run_id,
      prompt_version: i.extensions.prompt_version ?? null, history: i.extensions.history ?? null, candidates_analyzed: i.extensions.candidates_analyzed ?? null, trust: trustOf(i, { status: i.run_status }) })),
    rejections: rej,
    cross_findings: crossFindings(id, stages),
    actions,
    validation: { trust, checks, flagged: queue.map((q) => ({ ...q })), gaps },
  };
}

// ---------- actions and reviews ----------

const toActionRow = (r) => r && { id: r.id, req_id: reqLabel(r.req_id), finding_key: r.finding_key, title: r.title, owner: r.owner, due_date: r.due_date, status: r.status, created_at: r.created_at };

function checkDate(d, errors) {
  if (d === undefined || d === null || d === '') return null;
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) { errors.due_date = 'due_date must be a date like 2026-12-31'; return null; }
  return d;
}

export function createAction(body = {}) {
  const errors = {};
  const id = parseId(body.req_id);
  if (id === null || !db.prepare('SELECT 1 FROM requisitions WHERE id = ?').get(id)) errors.req_id = 'req_id must be an existing requisition';
  const key = typeof body.finding_key === 'string' ? body.finding_key.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!key) errors.finding_key = 'finding_key is required';
  if (!title) errors.title = 'title is required';
  if (!OWNERS.includes(body.owner)) errors.owner = `owner must be one of: ${OWNERS.join(', ')}`;
  const due = checkDate(body.due_date, errors);
  if (Object.keys(errors).length) throw new ValidationError(errors);
  if (db.prepare('SELECT 1 FROM dashboard_actions WHERE req_id = ? AND finding_key = ?').get(id, key)) throw new ValidationError({ finding_key: 'an action already exists for this finding' });
  const r = db.prepare('INSERT INTO dashboard_actions (req_id, finding_key, title, owner, due_date) VALUES (?, ?, ?, ?, ?)').run(id, key, title, body.owner, due);
  return toActionRow(db.prepare('SELECT * FROM dashboard_actions WHERE id = ?').get(r.lastInsertRowid));
}

export function updateAction(actionId, body = {}) {
  const cur = db.prepare('SELECT * FROM dashboard_actions WHERE id = ?').get(Number(actionId));
  if (!cur) return null;
  const errors = {};
  const owner = body.owner === undefined ? cur.owner : body.owner;
  const status = body.status === undefined ? cur.status : body.status;
  if (!OWNERS.includes(owner)) errors.owner = `owner must be one of: ${OWNERS.join(', ')}`;
  if (!ACTION_STATUSES.includes(status)) errors.status = `status must be one of: ${ACTION_STATUSES.join(', ')}`;
  const due = body.due_date === undefined ? cur.due_date : checkDate(body.due_date, errors);
  if (Object.keys(errors).length) throw new ValidationError(errors);
  db.prepare('UPDATE dashboard_actions SET owner = ?, status = ?, due_date = ? WHERE id = ?').run(owner, status, due, cur.id);
  return toActionRow(db.prepare('SELECT * FROM dashboard_actions WHERE id = ?').get(cur.id));
}

// A reviewer's decision on a flagged item; kept so it can feed the golden evaluation set later.
export function review(body = {}) {
  const errors = {};
  const id = parseId(body.req_id);
  if (id === null || !db.prepare('SELECT 1 FROM requisitions WHERE id = ?').get(id)) errors.req_id = 'req_id must be an existing requisition';
  const key = typeof body.item_key === 'string' ? body.item_key.trim() : '';
  if (!key) errors.item_key = 'item_key is required';
  if (!DECISIONS.includes(body.decision)) errors.decision = `decision must be one of: ${DECISIONS.join(', ')}`;
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : null;
  if (body.decision === 'correct' && !note) errors.note = 'a note is required when correcting an item';
  if (Object.keys(errors).length) throw new ValidationError(errors);
  db.prepare(`INSERT INTO review_decisions (req_id, item_key, decision, note) VALUES (?, ?, ?, ?)
              ON CONFLICT (req_id, item_key) DO UPDATE SET decision = excluded.decision, note = excluded.note, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(id, key, body.decision, note);
  return { req_id: reqLabel(id), item_key: key, decision: body.decision, note };
}
