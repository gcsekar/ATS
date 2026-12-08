// Dashboard for hiring managers and recruiters (KAN-31): one data model (`view`) that the web app renders as several screens.
// "What happened" (the run) is kept apart from "how much to trust it" (validation); both come from the agent_insights
// the Python agents store, plus the live pipeline in stage_events. Nothing here calls a model.
import { createHash } from 'node:crypto';
import { db } from './db.js';
import { ValidationError, parseId } from './requisitions.js';
import * as reasons from './reasons.js';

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

// A rejection's reason is its stored reject reason code (reject_reasons table); notes without one are coded by the table's patterns.
const UNCODED = 'Unclassified';
export function classify(text) {
  const code = reasons.classify(text);
  return code ? reasons.labelOf(code) : UNCODED;
}

function rejections(reqId, windowDays, now) {
  const since = new Date(now - windowDays * DAY).toISOString();
  const rows = db.prepare(`SELECT r.id, r.stage, r.reason_code, r.reason_cd, r.rejected_at FROM rejections r JOIN candidates c ON c.id = r.candidate_id
                           WHERE c.req_id = ? AND r.rejected_at >= ? ORDER BY r.rejected_at DESC`).all(reqId, since).map((r) => {
    const code = r.reason_cd ?? reasons.classify(r.reason_code);
    return { ...r, code, category: code ? reasons.labelOf(code) : UNCODED };
  });
  const counts = new Map(), codeOf = new Map();
  for (const r of rows) { counts.set(r.category, (counts.get(r.category) ?? 0) + 1); if (r.code) codeOf.set(r.category, r.code); }
  const total = rows.length, unclassified = counts.get(UNCODED) ?? 0;
  counts.delete(UNCODED);
  let reasonsList = [...counts].map(([label, n]) => ({ code: codeOf.get(label) ?? null, label, count: n })).sort((a, b) => b.count - a.count);
  // Groups under MIN_GROUP stay visible but are marked as small samples; the unclassified share is always its own bar.
  reasonsList = reasonsList.map((r) => ({ ...r, small: r.count < MIN_GROUP }));
  if (unclassified) reasonsList.push({ code: null, label: 'Couldn’t categorize', count: unclassified, unclassified: true, small: unclassified < MIN_GROUP });
  reasonsList = reasonsList.map((r) => ({ ...r, percent: pct(r.count, total) }));
  const small = reasonsList.filter((r) => r.small);
  return {
    window_days: windowDays, total, reasons: reasonsList, small_groups: small.length,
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

// ---------- requisition health (KAN-47): the Pipeline Health agent's recommendation, shown above the tabs ----------

function requisitionHealth(i) {
  if (!i) return null;
  const x = i.extensions, risk = x.risk ?? null;
  return {
    recommendation: i.recommendation, actions: x.actions ?? [], probability_of_missing_pct: x.probability_of_missing_pct ?? null, risk_level: x.risk_level ?? null,
    days_remaining: risk?.days_remaining ?? null, target_close_date: risk?.target_close_date ?? null, overdue: risk?.overdue ?? false, still_needed: risk?.still_needed ?? null,
    confidence: level(i.confidence), trust: trustOf(i, { status: i.run_status }), run_id: i.run_id, alternative: i.alternative, evidence: i.evidence,
    distribution: x.distribution ?? null, sla_adherence: x.sla_adherence ?? null, risk_drivers: x.risk_drivers ?? [],
    candidates_by_stage: risk?.candidates_by_stage ?? null, expected_hires_before_target: risk?.expected_hires_before_target ?? null, median_days_to_fill: risk?.median_days_to_fill ?? null,
    leading_candidates: risk?.steps_ahead_of_the_leading_candidates ?? [], based_on: risk?.based_on ?? null, thin_history_steps: risk?.thin_history_steps ?? [],
  };
}

// ---------- findings (bottlenecks) ----------

const CAUSES = {
  stage_sla: { label: 'Stage running late', owner: 'Talent ops', action: 'Free up capacity at this stage: add reviewers or interviewers, or book recurring slots this week.' },
  stage_rejections: { label: 'High rejection rate', owner: 'Hiring manager', action: 'Review the screening criteria and the job description for this stage, and calibrate reviewers.' },
  rejection_reason: { label: 'A common reason for rejection', owner: 'Recruiter', action: 'Address the cause before the next candidates reach this stage.' },
  offer_decline_reason: { label: 'Candidates decline offers for a fixable reason', owner: 'Hiring manager', action: 'Address the top decline reason before the next offers go out, for example compensation bands or the joining-date conversation.' },
  offer_timing: { label: 'Offers are taking too long', owner: 'Hiring manager', action: 'Shorten offer approvals and follow up with candidates within a day of the offer.' },
  panel_availability: { label: 'Interviewers are not available in time', owner: 'Engineering lead', action: 'Add an interviewer or free up interview slots before the SLA deadline, and book the next interview now.' },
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
    requisition_health: requisitionHealth(insights.find((i) => i.agent === 'pipeline_health')),
    agent_insights: insights.filter((i) => i.agent !== 'pipeline_health').map((i) => ({ agent: i.agent, recommendation: i.recommendation, confidence: level(i.confidence), alternative: i.alternative, evidence: i.evidence, run_id: i.run_id,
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


// ---------- run-level analysis (KAN-35) ----------
// One run: every agent's insights across all requisitions, with the orchestrator judge's verdict on each
// (actionable? grounded? free of unsupported claims?) next to the agent's own independent check.

const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const usdSum = (xs) => Math.round(xs.reduce((a, b) => a + (b ?? 0), 0) * 1e6) / 1e6;

export function runList(limit = -1) { // every run, newest first (a negative limit means no limit)
  return db.prepare(`SELECT r.run_id, r.name, r.notes, r.started_at, r.finished_at, r.status, a.status AS judgment, a.analysis,
      (SELECT COUNT(*) FROM agent_insights i WHERE i.run_id = r.run_id) AS insights
    FROM agent_runs r LEFT JOIN run_analysis a ON a.run_id = r.run_id ORDER BY r.started_at DESC LIMIT ?`).all(limit).map((r) => {
    const a = json(r.analysis, null);
    return { run_id: r.run_id, name: r.name ?? null, notes: r.notes ?? null, started_at: r.started_at, finished_at: r.finished_at, status: r.status, insights: r.insights, judgment: r.judgment ?? 'none',
      trust: a?.overall_trust ?? null, fully_sound_pct: a?.rates?.overall?.fully_sound_pct ?? null };
  });
}

export function runAnalysis(runId) {
  const id = runId ?? db.prepare('SELECT run_id FROM agent_runs ORDER BY started_at DESC LIMIT 1').get()?.run_id;
  const run = id && db.prepare('SELECT * FROM agent_runs WHERE run_id = ?').get(id);
  if (!run) return null;
  const row = db.prepare('SELECT * FROM run_analysis WHERE run_id = ?').get(run.run_id);
  const a = json(row?.analysis, null);
  const judged = new Map((a?.insights ?? []).map((j) => [j.insight_id, j]));
  const insights = db.prepare('SELECT * FROM agent_insights WHERE run_id = ? ORDER BY agent, id').all(run.run_id).map((r) => {
    const ext = json(r.extensions, {}), cost = json(r.cost_of_insight, {}), v = ext.validation, j = judged.get(r.id);
    return {
      id: r.id, agent: r.agent, req_id: ext.req_id ?? null, recommendation: r.recommendation, confidence: r.confidence, confidence_level: level(r.confidence),
      evidence_count: json(r.evidence, []).length, cost_usd: cost.usd_estimate ?? null, latency_ms: cost.latency_ms ?? null, model: cost.model ?? null,
      agent_check: v ? { supported: v.error ? null : !!v.supported, issues: v.issues ?? [], error: v.error ?? null, model: v.model ?? null, cost_usd: v.usd_estimate ?? null } : null,
      judgment: j ? { actionable: j.actionable, actionable_reason: j.actionable_reason, grounded: j.grounded, grounded_reason: j.grounded_reason, unsupported_claims: j.unsupported_claims } : null,
    };
  });

  const agents = [...new Set(insights.map((i) => i.agent))].map((name) => {
    const mine = insights.filter((i) => i.agent === name);
    const checked = mine.filter((i) => i.agent_check && i.agent_check.supported !== null);
    const summary = a?.agents?.find((x) => x.agent === name);
    return {
      agent: name, insights: mine.length, avg_confidence: avg(mine.map((i) => i.confidence)) === null ? null : Math.round(avg(mine.map((i) => i.confidence)) * 100) / 100,
      own_check_supported_pct: checked.length ? pct(checked.filter((i) => i.agent_check.supported).length, checked.length) : null, own_check_n: checked.length,
      cost_usd: usdSum(mine.flatMap((i) => [i.cost_usd, i.agent_check?.cost_usd])), rates: a?.rates?.by_agent?.[name] ?? null,
      summary: summary?.summary ?? null, concerns: summary?.concerns ?? [],
    };
  });

  const checkedAll = insights.filter((i) => i.agent_check && i.agent_check.supported !== null);
  const status = row?.status ?? 'none';
  const errors = json(run.errors, null) ?? [];
  const gaps = [];
  if (status === 'none') gaps.push('This run was made before run-level judgment existed, so only the agents’ own checks are shown.');
  if (status === 'failed') gaps.push(`The run-level judgment failed, so insights are not judged: ${row.error}`);
  if (status === 'skipped') gaps.push('No insights were produced, so there was nothing to judge.');
  if (a?.unjudged_insight_ids?.length) gaps.push(`The judge returned no verdict for ${plural(a.unjudged_insight_ids.length, 'insight')}.`);
  for (const e of errors) gaps.push(`${e.agent}: ${e.error}`);
  const missingChecks = insights.length - checkedAll.length;
  if (missingChecks) gaps.push(`${plural(missingChecks, 'insight')} had no working independent check by the agent’s own validator.`);
  if (insights.length && insights.length < 5) gaps.push(`Only ${plural(insights.length, 'insight')} in this run, so percentages move a lot with each one.`);

  const trend = db.prepare(`SELECT r.run_id, r.started_at, a.analysis FROM agent_runs r JOIN run_analysis a ON a.run_id = r.run_id AND a.status = 'complete'
    ORDER BY r.started_at DESC LIMIT 10`).all().reverse().map((t) => {
    const o = json(t.analysis, {})?.rates?.overall ?? {};
    return { run_id: t.run_id, started_at: t.started_at, judged: o.judged ?? 0, actionable_pct: o.actionable_pct ?? null, grounded_pct: o.grounded_pct ?? null, claims_free_pct: o.claims_free_pct ?? null };
  });

  return {
    runs: runList(),
    run: { run_id: run.run_id, name: run.name ?? null, notes: run.notes ?? null, started_at: run.started_at, finished_at: run.finished_at, status: run.status, requisitions: run.requisition_count,
      models: json(run.tiers, {}), errors },
    judgment: { status, model: row?.model ?? null, error: row?.error ?? null, prompt_version: a?.prompt_version ?? null,
      trust: a ? { level: a.overall_trust, reason: a.overall_summary } : { level: 'Not judged', reason: status === 'failed' ? 'The run-level judgment failed.' : 'This run has no run-level judgment.' },
      cross_agent_issues: a?.cross_agent_issues ?? [], top_actions: a?.top_actions ?? [] },
    totals: { insights: insights.length, agents: agents.length, requisitions: new Set(insights.map((i) => i.req_id).filter(Boolean)).size,
      rates: a?.rates?.overall ?? null, own_check_supported_pct: checkedAll.length ? pct(checkedAll.filter((i) => i.agent_check.supported).length, checkedAll.length) : null,
      own_check_n: checkedAll.length, cost_usd: usdSum([...insights.flatMap((i) => [i.cost_usd, i.agent_check?.cost_usd]), a?.cost?.usd_estimate]),
      judge_cost_usd: a?.cost?.usd_estimate ?? null },
    agents, insights, cross_agent_issues: a?.cross_agent_issues ?? [], trend, gaps,
  };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------- naming, annotating and deleting runs ----------

const MAX_RUN_NAME = 80, MAX_RUN_NOTES = 2000;

// A run can be given a name (shown in the Run drop-down) and notes for future reference. Empty clears it.
export function updateRun(runId, body = {}) {
  const cur = db.prepare('SELECT * FROM agent_runs WHERE run_id = ?').get(runId);
  if (!cur) return null;
  const errors = {};
  const text = (k, max) => {
    if (body[k] === undefined) return cur[k] ?? null;
    if (body[k] !== null && typeof body[k] !== 'string') { errors[k] = `${k} must be text`; return null; }
    const v = (body[k] ?? '').trim();
    if (v.length > max) errors[k] = `${k} must be at most ${max} characters`;
    return v || null;
  };
  if (body.name === undefined && body.notes === undefined) errors.name = 'send a name and/or notes';
  const name = text('name', MAX_RUN_NAME), notes = text('notes', MAX_RUN_NOTES);
  if (Object.keys(errors).length) throw new ValidationError(errors);
  db.prepare('UPDATE agent_runs SET name = ?, notes = ? WHERE run_id = ?').run(name, notes, cur.run_id);
  return runList().find((r) => r.run_id === cur.run_id);
}

// Deletes a run with its insights, run-level judgment and the pipeline snapshots taken for it. A run that is still running is refused.
export function deleteRun(runId) {
  const cur = db.prepare('SELECT run_id, status FROM agent_runs WHERE run_id = ?').get(runId);
  if (!cur) return null;
  if (cur.status === 'running') throw new ValidationError({ run_id: 'this run is still running; wait for it to finish before deleting it' });
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM agent_insights WHERE run_id = ?').run(cur.run_id);
    db.prepare('DELETE FROM run_analysis WHERE run_id = ?').run(cur.run_id);
    db.prepare('DELETE FROM dashboard_snapshots WHERE run_id = ?').run(cur.run_id);
    db.prepare('DELETE FROM agent_runs WHERE run_id = ?').run(cur.run_id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return true;
}

// ---------- run summary (KAN-36): every run on one table, newest first ----------

const RUN_STATUS = { completed: 'Complete', partial: 'Partial', failed: 'Failed', running: 'Running' };

// Per run: when it ran, its name and notes, the LLMs each agent ran and was validated with, what it cost, and its status.
export function runSummaries() {
  const cost = new Map(); // run_id -> usd: every insight, each agent's own check, and the run-level judge
  const checks = new Map(); // run_id -> { checked, passed }: the agents' own independent checks that ran
  const add = (id, v) => cost.set(id, (cost.get(id) ?? 0) + (v ?? 0));
  for (const i of db.prepare('SELECT run_id, cost_of_insight, extensions FROM agent_insights').all()) {
    const ext = json(i.extensions, {});
    add(i.run_id, json(i.cost_of_insight, {}).usd_estimate);
    add(i.run_id, ext.validation?.usd_estimate);
    if (ext.validation && !ext.validation.error) {
      const c = checks.get(i.run_id) ?? { checked: 0, passed: 0 };
      c.checked += 1;
      c.passed += ext.validation.supported ? 1 : 0;
      checks.set(i.run_id, c);
    }
  }
  const judged = new Map(db.prepare("SELECT run_id, analysis FROM run_analysis WHERE status = 'complete'").all().map((a) => [a.run_id, json(a.analysis, {})]));
  const insights = new Map(db.prepare('SELECT run_id, COUNT(*) AS n FROM agent_insights GROUP BY run_id').all().map((r) => [r.run_id, r.n]));
  return db.prepare('SELECT run_id, name, notes, started_at, finished_at, status, requisition_count, tiers FROM agent_runs ORDER BY started_at DESC, run_id DESC').all().map((r) => {
    const tiers = json(r.tiers, {});
    const llms = Object.entries(tiers ?? {}).map(([agent, m]) => ({ agent, kind: agent === 'orchestrator' ? 'judge' : 'agent', execution: m?.execution ?? null, validation: m?.validation ?? null }))
      .sort((a, b) => (a.kind === 'judge') - (b.kind === 'judge') || a.agent.localeCompare(b.agent));
    const usd = (cost.get(r.run_id) ?? 0) + (judged.get(r.run_id)?.cost?.usd_estimate ?? 0);
    const rates = judged.get(r.run_id)?.rates?.overall ?? null; // the orchestrator judge's verdicts on every insight of the run
    const own = checks.get(r.run_id);
    return { run_id: r.run_id, started_at: r.started_at, finished_at: r.finished_at, name: r.name ?? null, notes: r.notes ?? null, status: r.status, status_label: RUN_STATUS[r.status] ?? r.status,
      requisitions: r.requisition_count, insights: insights.get(r.run_id) ?? 0, llms,
      actionable_pct: rates?.actionable_pct ?? null, grounded_pct: rates?.grounded_pct ?? null, judged: rates?.judged ?? 0,
      agent_checks_pct: own ? pct(own.passed, own.checked) : null, agent_checks_n: own?.checked ?? 0, cost_usd: insights.has(r.run_id) || judged.has(r.run_id) ? Math.round(usd * 1e6) / 1e6 : null };
  });
}
