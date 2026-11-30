// AI candidate sourcing (KAN-18): generates a pipeline of sample candidates for a requisition
// with a chosen mix of High / Medium / Low quality profiles, and saves them.
// KAN-21: generates 2x the requested number and spreads them over the sourcing flow, from the first
// step to the last (including rejection sub-steps), each stage with a note of 50 words or less and
// a mix of within-SLA and out-of-SLA stages.
import * as reqs from './requisitions.js';
import * as sourcing from './sourcing.js';
import * as candidates from './candidates.js';
import * as sla from './sla.js';
import { JdError, fillPrompt, callLlm } from './jd.js';

export const MAX_COUNT = 50;
export const TIERS = ['High', 'Medium', 'Low'];
// One default prompt covering all three profile qualities. It is sent once per candidate, with
// {{quality}} and {{channel}} filled in for that candidate.
export const DEFAULT_PROMPT = `You are helping create realistic sample candidates for an applicant tracking system. Create ONE {{quality}} quality candidate profile for the role below, following the definition of that quality.

High quality profile:
The candidate is sourced from the right sourcing channel, e.g. Engineering profiles come from channels with Role Sourced either Engineering or Both.
The candidate's profile matches at least 80% of the job description: nearly all required skills, at a depth that fits the level, leaving out only a few minor or nice-to-have skills.

Medium quality profile:
The candidate is sourced from a channel picked at random, with a higher weightage of profiles coming from channels with Role sourced matching Requisition type. For example for Engineering requisition, 50% comes from Engineering sourcing channel, 20% comes from sourcing channel tagged as Both. Rest comes from sourcing channel tagged as Non-Engineering
The candidate's profile matches between 50% and 80% of the job description: roughly two thirds of the required skills, with several important ones missing and some related but not required skills instead.

Low quality profile:
The candidate is sourced from a channel picked at random, with a higher weightage of profiles coming from channels with Role sourced mismatching Requisition type. For example for Engineering requisition, 50% comes from Non-Engineering sourcing channel, 20% comes from sourcing channel tagged as Both. Rest comes from sourcing channel tagged as Engineering
The candidate's profile matches less than 50% of the job description: only a few required skills, mostly unrelated or very general ones, with most important skills missing.


Role title: {{title}}
Role family: {{role_family}}
Level: {{level}}

Job description:
{{job_description}}

Quality to create: {{quality}}
Sourced from: {{channel}}

Reply with JSON only, with exactly these keys:
{"name": "<a realistic full name>", "skill_desc": "<the candidate's skillset in 3 to 6 sentences, plain text, no percentages, no mention of the job description>", "data_class": "<why this profile is {{quality}} quality, 50 words or less>"}`;

// Splits `count` into High/Medium/Low counts by percentage (largest remainder, so the total is exact).
export function split(count, mix) {
  const raw = TIERS.map((t) => (count * mix[t]) / 100);
  const out = raw.map(Math.floor);
  let left = count - out.reduce((a, b) => a + b, 0);
  raw.map((r, i) => [r - out[i], i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { out[i] += 1; left -= 1; } });
  return Object.fromEntries(TIERS.map((t, i) => [t, out[i]]));
}

const suits = (c, req) => (c.role_family === 'Both' || c.role_family === req.role_family) && c.levels.includes(req.level);

function pick(channels, req, tier, rnd = Math.random) {
  const weight = (c) => {
    const ok = suits(c, req);
    if (tier === 'High') return ok ? 1 : 0;
    return tier === 'Medium' ? (ok ? 3 : 1) : (ok ? 1 : 3);
  };
  let ws = channels.map(weight);
  if (ws.every((w) => w === 0)) ws = channels.map(() => 1); // no suitable channel configured
  let r = rnd() * ws.reduce((a, b) => a + b, 0);
  const i = ws.findIndex((w) => (r -= w) < 0);
  return channels[i === -1 ? channels.length - 1 : i];
}

export function validate(body = {}) {
  const count = body.count;
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) throw new JdError(`count must be a whole number from 1 to ${MAX_COUNT}`);
  const mix = body.mix || {};
  if (TIERS.some((t) => !Number.isInteger(mix[t]) || mix[t] < 0 || mix[t] > 100)) throw new JdError('mix must give High, Medium and Low as whole percentages');
  if (TIERS.reduce((a, t) => a + mix[t], 0) !== 100) throw new JdError('The High, Medium and Low percentages must add up to 100');
  const prompt = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt : DEFAULT_PROMPT;
  if (prompt.length > 8000) throw new JdError('prompt is too long (max 8000 characters)');
  return { count, mix, prompt };
}

const words = (s, n) => String(s).trim().split(/\s+/).slice(0, n).join(' ');

function parseReply(text) {
  const m = /\{[\s\S]*\}/.exec(text);
  let o;
  try { o = JSON.parse(m ? m[0] : text); } catch { throw new JdError('LLM returned an unreadable candidate', 502); }
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  if (!str(o.name) || !str(o.skill_desc) || !str(o.data_class)) throw new JdError('LLM returned an incomplete candidate', 502);
  return { name: str(o.name).slice(0, 100), skill_desc: str(o.skill_desc), data_class: words(o.data_class, 50) };
}

// Runs `fn` over `items` with a bounded number of requests in flight.
async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

// --- KAN-21: spread candidates over the flow ------------------------------------------------

export const MULTIPLIER = 2;
const DAY = 86400000;
export const norm = (n) => n.toLowerCase().replace(/\s+/g, ' ').trim();
// What a configured step is, from its name (names are user-configurable, e.g. "Core Skill Interview [L1]").
export function kindOf(name) {
  const n = norm(name);
  if (/soft skill|leadership/.test(n)) return 'soft';
  if (/offer/.test(n) && /accept/.test(n)) return 'accepted';
  if (/offer/.test(n)) return 'offer';
  if (/profile received|screening|core|interview|\bl[12]\b/.test(n)) return 'technical';
  return 'other';
}
const INTERVIEW_DELAYS = ['Interviewer availability: the panel was on leave or fully booked, so the slot slipped',
  'Interviewer availability: the interviewer had to reschedule at short notice',
  'Interviewer availability: no common slot between the panel members and the candidate',
  'Candidate asked to reschedule because of a prior commitment',
  'Feedback from the interviewer was submitted late'];
const OTHER_DELAYS = ['Hiring manager approval took longer than planned', 'Awaiting feedback consolidation from the panel',
  'Candidate was slow to respond and share documents', 'Compensation approval needed extra review', 'Calendar clashes around a company event'];
// Rejections at technical steps are about core or expected technical skills only. Sometimes the cause is
// the requisition itself: a poor job description, or a poor sourcing channel.
const TECH_JD = 'The job description was vague or unrealistic about the core technical skills, so the sourced profile lacked the expected technical skills';
const TECH_CHANNEL = (ch) => `Sourced from a poor-fit channel (${ch}); the candidate lacked the core technical skills expected for the role`;
const TECH_SKILLS = ['Core technical skills were too shallow for the level, with gaps in fundamentals', 'Missing several required technologies from the job description',
  'Could not demonstrate hands-on depth in the primary tech stack', 'Weak system design and problem solving for the expected level',
  'Coding exercise showed poor code quality and limited knowledge of core concepts'];
const SOFT_SKILLS = ['Communication was unclear and the candidate struggled to articulate past decisions', 'Weak interpersonal skills and limited collaboration with peers',
  'Poor articulation of trade-offs and impact when discussing past projects', 'Did not listen well or handle disagreement constructively', 'Low ownership and weak stakeholder communication'];
const LEADERSHIP = ['Limited evidence of leading and growing a team at this level', 'Could not articulate a clear vision or strategy expected from a leader',
  'Weak people-management examples: coaching, feedback and conflict handling', 'Struggled to influence stakeholders and communicate across teams'];
const LEADER_LEVEL = /manager|director|vp|chief|staff|principal|senior/i;
const OFFER_DECLINE = ['declined the offer for a higher compensation package elsewhere', 'accepted a counter-offer from the current employer',
  'declined because the role scope was smaller than expected', 'declined because of relocation or work-mode (remote/hybrid) constraints',
  'declined because the notice period and joining date could not be aligned', 'chose a competing offer with a stronger growth path'];

const choice = (arr, rnd) => arr[Math.floor(rnd() * arr.length) % arr.length];

// One slot per place a candidate can be: active at a main step, or rejected at a step that has a rejection sub-step.
export function slots(steps) {
  const out = [];
  // No candidates are placed in the final "Offer Accepted" step.
  for (let i = steps.length - 1; i >= 0; i--) {
    if (kindOf(steps[i].name) === 'accepted') continue;
    out.push({ index: i, rejected: false });
    if (steps[i].substeps.length) out.push({ index: i, rejected: true });
  }
  return out; // deepest first
}

// Candidates arrive best-quality first; they are spread evenly over the slots from deepest to shallowest,
// so strong profiles progress furthest and weak ones drop out early, with every stage covered.
export const assignSlots = (total, steps) => {
  const all = slots(steps);
  return Array.from({ length: total }, (_, j) => all[Math.floor((j * all.length) / total)]);
};

// Builds the stage history for one candidate: timestamps (some stages within SLA, some past it), plus
// the facts the note writer needs for each stage.
export function buildJourney(slot, steps, channel, now = Date.now(), rnd = Math.random, jdQuality = null, level = '') {
  const n = slot.index + 1;
  const spans = [];
  for (let k = 0; k < n; k++) {
    const within = kindOf(steps[k].name) === 'accepted' || rnd() < 0.5;
    const days = steps[k].sla_days * (within ? 0.3 + 0.6 * rnd() : 1.2 + 1.0 * rnd());
    const reason = within ? null : choice(['technical', 'soft'].includes(kindOf(steps[k].name)) ? INTERVIEW_DELAYS : OTHER_DELAYS, rnd);
    spans.push({ ms: Math.max(days * DAY, 60000), within, reason });
  }
  const tail = slot.rejected ? (0.1 + 0.9 * rnd()) * DAY : 0; // how long ago the last stage closed
  let t = now - tail - (slot.rejected ? 0 : 0);
  const iso = (ms) => new Date(ms).toISOString();
  const events = [];
  const stages = [];
  // Walk backwards from now so that the last stage ends (or is still open) at "now".
  for (let k = n - 1; k >= 0; k--) {
    const end = t;
    const start = end - spans[k].ms;
    const open = k === n - 1 && !slot.rejected;
    const sla = `${steps[k].sla_days}-day SLA, ${spans[k].within ? 'within SLA' : `exceeded the SLA (${(spans[k].ms / DAY).toFixed(1)} days)`}`;
    const info = { stage: steps[k].name, kind: kindOf(steps[k].name), state: open ? 'open' : 'approved', within: spans[k].within, sla_days: steps[k].sla_days,
      status: open ? (kindOf(steps[k].name) === 'accepted' ? 'Offer accepted by the candidate' : 'In progress') : 'Approved to the next step', sla, delay: spans[k].reason };
    events.unshift({ stage: steps[k].name, entered_at: iso(start), exited_at: open ? null : iso(end), outcome: open ? null : (slot.rejected && k === n - 1 ? 'Rejected' : 'Approved') });
    stages.unshift(info);
    t = start;
  }
  const applied_at = iso(t);
  let rejection = null;
  if (slot.rejected) {
    const step = steps[slot.index];
    const kind = kindOf(step.name);
    const last = kind === 'offer';
    const sub = step.substeps[0].name;
    let why;
    let reason;
    if (last) { reason = `The candidate ${choice(OFFER_DECLINE, rnd)}`; why = `${reason}. Give a decent, specific explanation of why the offer was declined`; }
    else if (kind === 'soft') { reason = choice(LEADER_LEVEL.test(level) ? [...SOFT_SKILLS, ...LEADERSHIP] : SOFT_SKILLS, rnd); why = `Soft-skill rejection only (not technical): ${reason}`; }
    else {
      // Technical steps: core/expected technical skills only. A high quality job description points to the
      // sourcing channel, otherwise to the description; unknown quality gives a balanced mix.
      const cause = rnd() < 0.6 ? (jdQuality === 'High' ? TECH_CHANNEL : jdQuality ? TECH_JD : choice([TECH_JD, TECH_CHANNEL], rnd)) : null;
      const r = cause ?? choice(TECH_SKILLS, rnd);
      reason = typeof r === 'function' ? r(channel) : r;
      why = `Technical-skills rejection only: ${reason}`;
    }
    stages[stages.length - 1].status = 'Completed, then the candidate was rejected';
    stages[stages.length - 1].state = 'rejected-after';
    stages.push({ stage: sub, status: last ? 'Offer rejected by the candidate' : 'Rejected (process ends here)', sla: 'no SLA', delay: null, why, reason, kind, state: 'rejection-step' });
    const rejectedAt = iso(now - tail);
    events.push({ stage: sub, entered_at: rejectedAt, exited_at: rejectedAt, outcome: 'Rejected' });
    rejection = { stage: step.name, rejected_at: rejectedAt };
  }
  return { applied_at, events, stages, rejection };
}

export const NOTES_PROMPT = `You are writing the recruiter notes kept in an applicant tracking system for a sample candidate. The notes will be used for analysis, dashboards and retrieval, so make each one specific and relevant to its workflow step.

Role title: {{title}}
Role family: {{role_family}}
Level: {{level}}
Candidate: {{name}} (profile quality: {{quality}}, sourced from {{channel}})
Candidate skills: {{skills}}

Stages, in order:
{{stages}}

Write one note per stage above, in the same order. Each note must be 50 words or less, mention the facts given for that stage (including the SLA outcome and delay reason where one is given, and the rejection reason where one is given), and read like a real recruiter's note about this candidate. Reply with JSON only, with exactly one entry per stage listed above (no more, no fewer): {"notes": [{"stage": "<stage name exactly as listed>", "note": "<note>"}, ...]}`;

const describe = (stages) => stages.map((s, i) => `${i + 1}. ${s.stage} - ${s.status}; ${s.sla}${s.delay ? `; reason for SLA miss: ${s.delay}` : ''}${s.why ? `; reason: ${s.why}` : ''}`).join('\n');

// Accepts notes as strings or {stage, note} objects. Matches by stage name when the reply names the
// stages, otherwise by position; returns null if any stage is left without a note.
export function parseNotes(text, stageNames) {
  const m = /\{[\s\S]*\}/.exec(text);
  let o;
  try { o = JSON.parse(m ? m[0] : text); } catch { return null; }
  const list = Array.isArray(o) ? o : Array.isArray(o?.notes) ? o.notes : o?.notes && typeof o.notes === 'object' ? Object.values(o.notes) : [];
  const str = (x) => (typeof x === 'string' ? x : x && typeof x === 'object' ? (x.note ?? x.text ?? '') : '');
  const named = new Map(list.filter((x) => x && typeof x === 'object' && typeof x.stage === 'string').map((x) => [norm(x.stage), String(str(x)).trim()]));
  const out = stageNames.map((n, i) => (named.size ? named.get(norm(n)) : undefined) || String(str(list[i])).trim());
  return out.every(Boolean) ? out.map((x) => words(x, 50)) : null;
}

async function writeNotes(prompt, stageNames) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const notes = parseNotes(await callLlm(prompt, 2500), stageNames);
    if (notes) return notes;
  }
  throw new JdError('LLM did not return a note for every stage; please try again', 502);
}

export async function generate(body) {
  const { count, mix, prompt } = validate(body);
  const req = reqs.get(body.req_id);
  if (!req) throw new JdError('Requisition not found', 400);
  if (req.status !== 'New' && req.status !== 'In-Progress') throw new JdError(`Candidates can only be added to an active requisition (this one is ${req.status})`);
  const channels = sourcing.list();
  if (channels.length === 0) throw new JdError('No sourcing channels are configured. Add some under Settings > Sourcing > Channels first.');
  const steps = sla.get().steps;
  if (steps.length === 0) throw new JdError('No SLA target steps are defined. Configure them under Settings > Sourcing > SLA Targets first.');

  const total = count * MULTIPLIER;
  const counts = split(total, mix);
  const tiers = TIERS.flatMap((t) => Array.from({ length: counts[t] }, () => t)); // best quality first
  const where = assignSlots(total, steps);
  const plan = tiers.map((tier, i) => ({ tier, channel: pick(channels, req, tier), slot: where[i] }));
  const now = Date.now();
  const made = await pool(plan, 5, async ({ tier, channel, slot }) => {
    const text = await callLlm(fillPrompt(prompt, {
      quality: tier, channel: channel.name,
      title: req.title, role_family: req.role_family, level: req.level, job_description: req.skill_desc,
    }), 700);
    const cand = parseReply(text);
    const journey = buildJourney(slot, steps, channel.name, now, Math.random, req.jd_quality, req.level);
    const notes = await writeNotes(fillPrompt(NOTES_PROMPT, {
      title: req.title, role_family: req.role_family, level: req.level, name: cand.name, quality: tier, channel: channel.name,
      skills: cand.skill_desc, stages: describe(journey.stages),
    }), journey.stages.map((x) => x.stage));
    // Notes go on the stage events; the rejection sub-step note is also the rejection reason.
    journey.events.forEach((e, i) => { e.feedback = notes[i]; });
    if (journey.rejection) journey.rejection.reason_code = notes[notes.length - 1];
    return { ...cand, source_channel: channel.name, data_quality: tier, applied_at: journey.applied_at, events: journey.events, rejection: journey.rejection };
  });
  return candidates.createGenerated(body.req_id, made);
}
