// Sourcing history (KAN-23): generates historical requisitions and candidates spread over the sourcing
// flow, for analysis, dashboards and RAG. Everything is template-based (no LLM calls), because the
// default is 1000 requisitions x 15+ profiles each. Rows are flagged is_history = 1 so they never show
// up in the live Requisitions / Sourcing Flow pages.
import { db } from './db.js';
import * as reqs from './requisitions.js';
import * as sla from './sla.js';
import * as sourcing from './sourcing.js';
import * as reasons from './reasons.js';
import { TIERS, split, slots, buildJourney, kindOf } from './aisourcing.js';

export const ENGINEERING_TITLES = {
  'Frontend Engineer': ['React', 'TypeScript', 'HTML/CSS', 'state management', 'web performance', 'accessibility'],
  'Backend Engineer': ['Node.js or Java', 'REST API design', 'SQL databases', 'caching', 'microservices', 'message queues'],
  'Full-Stack Engineer': ['React', 'Node.js', 'SQL', 'API design', 'cloud deployment', 'testing'],
  'DevOps Engineer': ['CI/CD pipelines', 'Kubernetes', 'Terraform', 'AWS', 'observability', 'Linux administration'],
  'Site Reliability Engineer (SRE)': ['SLOs and error budgets', 'incident response', 'Kubernetes', 'Prometheus', 'capacity planning', 'Go or Python'],
  'Data Engineer': ['Spark', 'SQL', 'Airflow', 'data modeling', 'Kafka', 'cloud data warehouses'],
  'Machine Learning Engineer': ['Python', 'PyTorch', 'model deployment', 'feature engineering', 'MLOps', 'evaluation metrics'],
  'Security Engineer': ['threat modeling', 'application security', 'penetration testing', 'IAM', 'network security', 'vulnerability management'],
  'Mobile Engineer': ['Swift or Kotlin', 'React Native', 'mobile architecture', 'app store releases', 'offline sync', 'mobile performance'],
  'QA Automation Engineer': ['Selenium or Playwright', 'test frameworks', 'CI integration', 'API testing', 'performance testing', 'test strategy'],
};
export const NON_ENGINEERING_TITLES = {
  'Product Manager': ['product roadmaps', 'user research', 'prioritization', 'stakeholder management', 'product analytics', 'PRDs'],
  'UX/UI Designer': ['Figma', 'wireframing', 'user research', 'design systems', 'prototyping', 'usability testing'],
  'Data Analyst': ['SQL', 'dashboards', 'statistics', 'Python or R', 'data storytelling', 'A/B testing'],
  'Scrum Master / Agile Coach': ['Scrum facilitation', 'Kanban', 'team coaching', 'agile metrics', 'impediment removal', 'retrospectives'],
  'Technical Writer': ['API documentation', 'docs-as-code', 'information architecture', 'Markdown', 'editing', 'user manuals'],
  'Customer Success Manager': ['customer onboarding', 'renewals', 'account health', 'enterprise relationships', 'adoption planning', 'churn reduction'],
  'Solutions Architect / Sales Engineer': ['solution design', 'technical demos', 'RFP responses', 'integration architecture', 'pre-sales discovery', 'cloud platforms'],
  'Technical Recruiter': ['technical sourcing', 'candidate screening', 'ATS tools', 'offer negotiation', 'stakeholder management', 'employer branding'],
  'Product Marketing Manager': ['positioning and messaging', 'go-to-market', 'competitive analysis', 'launch planning', 'sales enablement', 'customer segmentation'],
  'IT Support Specialist': ['hardware troubleshooting', 'Windows and macOS support', 'networking basics', 'ticketing tools', 'identity management', 'onboarding laptops'],
};
const ADJACENT = ['Git', 'Agile ways of working', 'Jira', 'Excel', 'presentation skills', 'project coordination', 'Slack and email communication'];

export const DEFAULTS = { total: 1000, mix: { High: 30, Medium: 40, Low: 30 }, right_channel_pct: 75, engineering_pct: 50, min_profiles: 15 };
export const MAX_TOTAL = 5000;
const MAX_PROFILES = 100;
const DAY = 86400000;

const FIRST = ['Aarav', 'Maya', 'Liam', 'Sofia', 'Noah', 'Priya', 'Ethan', 'Zara', 'Lucas', 'Mei', 'Omar', 'Elena', 'Kenji', 'Amara', 'Diego', 'Hannah', 'Ravi', 'Chloe', 'Tariq', 'Nina', 'Jonas', 'Leila', 'Samuel', 'Isha', 'Mateo', 'Grace', 'Arjun', 'Olivia', 'Yusuf', 'Anya'];
const LAST = ['Patel', 'Nguyen', 'Garcia', 'Kim', 'Johnson', 'Okafor', 'Rossi', 'Chen', 'Singh', 'Silva', 'Muller', 'Haddad', 'Tanaka', 'Brown', 'Ivanov', 'Lopez', 'Sharma', 'Williams', 'Cohen', 'Dubois', 'Reddy', 'Park', 'Santos', 'Khan', 'Anderson', 'Mehta', 'Costa', 'Fischer', 'Das', 'Moreau'];

const rndInt = (lo, hi, rnd) => lo + Math.floor(rnd() * (hi - lo + 1));
const choice = (arr, rnd) => arr[Math.floor(rnd() * arr.length) % arr.length];
const shuffle = (arr, rnd) => { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; };
const words = (s, n) => String(s).trim().split(/\s+/).slice(0, n).join(' ');
const lowerFirst = (s) => s.charAt(0).toLowerCase() + s.slice(1);

export function validate(body = {}) {
  const errors = {};
  const num = (k, lo, hi, def) => {
    const v = body[k] === undefined ? def : body[k];
    if (!Number.isInteger(v) || v < lo || v > hi) errors[k] = `${k} must be a whole number from ${lo} to ${hi}`;
    return v;
  };
  const total = num('total', 1, MAX_TOTAL, DEFAULTS.total);
  const right_channel_pct = num('right_channel_pct', 0, 100, DEFAULTS.right_channel_pct);
  const engineering_pct = num('engineering_pct', 0, 100, DEFAULTS.engineering_pct);
  const min_profiles = num('min_profiles', 15, MAX_PROFILES, DEFAULTS.min_profiles);
  const mix = body.mix === undefined ? DEFAULTS.mix : body.mix;
  if (!mix || TIERS.some((t) => !Number.isInteger(mix[t]) || mix[t] < 0 || mix[t] > 100)) errors.mix = 'mix must give High, Medium and Low as whole percentages';
  else if (TIERS.reduce((a, t) => a + mix[t], 0) !== 100) errors.mix = 'The High, Medium and Low percentages must add up to 100';
  if (Object.keys(errors).length) throw new reqs.ValidationError(errors);
  return { total, mix, right_channel_pct, engineering_pct, min_profiles };
}

// --- Text -------------------------------------------------------------------------------------

function jobDescription(title, level, skills, quality) {
  if (quality === 'High') {
    return `## ${title} (${level})\n\nWe are hiring a ${title} to join a growing product team and own meaningful work end to end.\n\n**Responsibilities**\n- Deliver high-quality work for the ${title.toLowerCase()} function at ${level} scope\n- Collaborate with product, design and engineering peers; mentor teammates\n- Improve processes, quality and documentation\n\n**Required skills**\n${skills.slice(0, 5).map((s) => `- ${s}`).join('\n')}\n\n**Nice to have**\n- ${skills[5]}\n- ${ADJACENT[0]}`;
  }
  if (quality === 'Medium') {
    return `## ${title} (${level})\n\nWe are looking for a ${title} with experience in ${skills.slice(0, 3).join(', ')} and good communication skills. You will work with several teams and help deliver our roadmap.`;
  }
  return `We need a ${title}. Must be a strong team player with good technical skills, able to work on many different things and learn fast.`;
}

function profile(title, skills, tier, rnd) {
  const some = (n) => shuffle([...skills], rnd).slice(0, n);
  let list;
  if (tier === 'High') list = [...skills.slice(0, 5), choice(ADJACENT, rnd)];
  else if (tier === 'Medium') list = [...some(3), ...shuffle([...ADJACENT], rnd).slice(0, 2)];
  else list = [...some(1), ...shuffle([...ADJACENT], rnd).slice(0, 3)];
  const years = tier === 'High' ? rndInt(5, 12, rnd) : tier === 'Medium' ? rndInt(3, 8, rnd) : rndInt(1, 5, rnd);
  const fit = { High: 'covers nearly all of the required skills', Medium: 'covers about two thirds of the required skills, with notable gaps', Low: 'covers only a few of the required skills' }[tier];
  return {
    skill_desc: `${years} years of experience as a ${title.toLowerCase()}. Skills: ${list.join(', ')}. ${tier === 'Low' ? 'Mostly general or adjacent experience.' : 'Has delivered comparable work in previous roles.'}`,
    data_class: `${tier} quality: the profile ${fit}.`,
  };
}

const SLA_TEXT = (i) => (i.within ? `Completed within the ${i.sla_days}-day SLA.` : `Missed the ${i.sla_days}-day SLA: ${lowerFirst(i.delay || 'scheduling delays')}.`);
const FIRST_PASS = ['Resume matches the core requirements; moved forward.', 'Experience is relevant to the role; shortlisted.', 'Profile shows solid fit on skills and level; approved for screening.'];
const TECH_PASS = ['Demonstrated solid command of the core technical skills.', 'Strong fundamentals and relevant hands-on examples.', 'Good technical depth for the level; clear problem-solving approach.'];
const SOFT_PASS = ['Communicated clearly and showed strong collaboration.', 'Articulated impact well and handled scenario questions confidently.', 'Good interpersonal skills and ownership; panel positive.'];
const ASSESSED = ['Panel completed the assessment.', 'Evaluation finished; feedback consolidated.', 'Interview round completed and scored.'];
const OPEN = ['Awaiting panel feedback.', 'Interview scheduled and in progress.', 'Evaluation underway.'];

// A short (50 words or less) note for one stage of a candidate's journey, relevant to that step.
export function noteFor(i, ctx, rnd) {
  let text;
  if (i.state === 'rejection-step') {
    text = i.kind === 'offer' ? `Offer rejected. ${i.reason}.` : `Rejected at ${i.stage.replace(/ Rejection.*$/i, '')}. ${i.reason}.`;
    return words(text, 50);
  }
  if (i.kind === 'accepted') return words(`Offer accepted by ${ctx.name}. Joining date confirmed and onboarding initiated for the ${ctx.title} role.`, 50);
  const sla = SLA_TEXT(i);
  if (i.state === 'open') {
    if (i.kind === 'offer') text = `Offer extended to ${ctx.name} for the ${ctx.title} role; awaiting response. ${i.within ? 'Within SLA so far.' : `Past the SLA: ${lowerFirst(i.delay || 'approvals delayed')}.`}`;
    else text = `${i.stage}: in progress. ${choice(OPEN, rnd)} ${i.within ? 'Within SLA so far.' : `Already past the SLA: ${lowerFirst(i.delay || 'scheduling delays')}.`}`;
  } else if (i.kind === 'offer') {
    text = `Offer extended with compensation and joining date discussed; candidate accepted the terms. ${sla}`;
  } else if (/profile received/i.test(i.stage)) {
    text = `Profile received via ${ctx.channel} for the ${ctx.title} role. ${i.state === 'approved' ? choice(FIRST_PASS, rnd) : 'Resume reviewed against the job description.'} ${sla}`;
  } else if (i.kind === 'soft') {
    text = `${i.stage}: ${i.state === 'approved' ? choice(SOFT_PASS, rnd) : choice(ASSESSED, rnd)} ${sla}`;
  } else {
    text = `${i.stage}: ${i.state === 'approved' ? choice(TECH_PASS, rnd) : choice(ASSESSED, rnd)} ${sla}`;
  }
  return words(text, 50);
}

// --- Generation -------------------------------------------------------------------------------

const rightFor = (c, family) => c.role_family === 'Both' || c.role_family === family;
const clamp = (x) => Math.min(0.999, Math.max(0, x));

// Plan one requisition's candidates: returns the slot each candidate occupies, honouring the rules
// - Low quality requisition + wrong channel: never in the "accepted" step
// - Medium/High requisition + right channel: at least one candidate in the "accepted" step
export function planRequisition({ steps, quality, numRoles, profiles, rightPct, rnd = Math.random }) {
  const base = slots(steps); // deepest first, no accepted step
  const accIdx = steps.findIndex((s) => kindOf(s.name) === 'accepted');
  const all = accIdx >= 0 ? [{ index: accIdx, rejected: false, accepted: true }, ...base] : base;
  const offerRejected = base.find((s) => s.rejected && kindOf(steps[s.index].name) === 'offer');
  const cands = Array.from({ length: profiles }, () => ({ right: rnd() * 100 < rightPct }));
  if (quality !== 'Low' && !cands.some((c) => c.right)) cands[0].right = true;
  const q = { High: 0.7, Medium: 0.5, Low: 0.3 }[quality];
  for (const c of cands) {
    c.strength = q + (c.right ? 0.2 : -0.15) + (rnd() - 0.5) * 0.6;
    const pos = clamp(1 - c.strength + (rnd() - 0.5) * 0.15);
    c.slot = all[Math.floor(pos * all.length)];
  }
  if (accIdx >= 0) {
    const ok = (c) => !(quality === 'Low' && !c.right);
    // Never exceed the number of roles: extra "accepted" candidates are turned into declined offers.
    const accepted = cands.filter((c) => c.slot.accepted).sort((a, b) => b.strength - a.strength);
    accepted.forEach((c, k) => { if (!ok(c) || k >= numRoles) c.slot = offerRejected ?? base[0]; });
    if (quality !== 'Low' && !cands.some((c) => c.slot.accepted)) {
      const best = cands.filter((c) => c.right).sort((a, b) => b.strength - a.strength)[0];
      best.slot = all[0];
    }
  }
  return cands;
}

const iso = (ms) => new Date(ms).toISOString();

export function generate(body) {
  const cfg = validate(body);
  const steps = sla.get().steps;
  if (steps.length === 0) throw Object.assign(new Error('No SLA target steps are defined. Configure them under Settings > Sourcing > SLA Targets first.'), { status: 400 });
  const channels = sourcing.list();
  if (channels.length === 0) throw Object.assign(new Error('No sourcing channels are configured. Add some under Settings > Sourcing > Channels first.'), { status: 400 });
  const rnd = Math.random;
  const now = Date.now();
  const baseline = new Map(steps.map((s) => [s.name, s.sla_days]));

  const counts = split(cfg.total, cfg.mix);
  const qualities = shuffle(TIERS.flatMap((t) => Array.from({ length: counts[t] }, () => t)), rnd);

  const insReq = db.prepare('INSERT INTO requisitions (title, skill_desc, role_family, level, opened_at, status, target_close_days, num_roles, jd_quality, is_history) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)');
  const insCand = db.prepare('INSERT INTO candidates (req_id, source_channel, name, skill_desc, applied_at, data_quality, data_class) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insEvt = db.prepare('INSERT INTO stage_events (candidate_id, stage, entered_at, exited_at, outcome, feedback, baseline_sla_days, current_sla_days, sla_delay_days) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insRej = db.prepare('INSERT INTO rejections (candidate_id, stage, reason_code, reason_cd, rejected_at) VALUES (?, ?, ?, ?, ?)');

  const stats = { requisitions: 0, candidates: 0, accepted: 0, rejected: 0, wrong_channel: 0 };
  db.exec('BEGIN');
  try {
    clearRows();
    for (const quality of qualities) {
      const family = rnd() * 100 < cfg.engineering_pct ? 'Engineering' : 'Non-Engineering';
      const titles = family === 'Engineering' ? ENGINEERING_TITLES : NON_ENGINEERING_TITLES;
      const title = choice(Object.keys(titles), rnd);
      const skills = titles[title];
      const level = choice(reqs.LEVELS, rnd).value;
      const numRoles = rndInt(1, 3, rnd);
      const profiles = cfg.min_profiles + rndInt(0, 10, rnd);
      const right = channels.filter((c) => rightFor(c, family));
      const wrong = channels.filter((c) => !rightFor(c, family));
      const plan = planRequisition({ steps, quality, numRoles, profiles, rightPct: cfg.right_channel_pct, rnd });
      const closedAt = now - rndInt(30, 700, rnd) * DAY;

      const rows = plan.map((c) => {
        const channel = choice(c.right ? (right.length ? right : channels) : (wrong.length ? wrong : channels), rnd);
        const tier = c.strength > 0.62 ? 'High' : c.strength > 0.4 ? 'Medium' : 'Low';
        const p = profile(title, skills, tier, rnd);
        const name = `${choice(FIRST, rnd)} ${choice(LAST, rnd)}`;
        const j = buildJourney(c.slot, steps, channel.name, closedAt - rnd() * 20 * DAY, rnd, quality, level);
        const ctx = { title, name, channel: channel.name };
        j.events.forEach((e, i) => { e.feedback = noteFor(j.stages[i], ctx, rnd); });
        if (j.rejection) j.rejection.reason_code = j.events.at(-1).feedback;
        return { c, channel, tier, p, name, j };
      });

      const opened = Math.min(...rows.map((r) => Date.parse(r.j.applied_at))) - rndInt(1, 3, rnd) * DAY;
      const accepted = rows.filter((r) => r.c.slot.accepted).length;
      const reqId = Number(insReq.run(title, jobDescription(title, level, skills, quality), family, level, iso(opened),
        accepted > 0 ? 'Fulfilled' : 'Canceled', rndInt(30, 90, rnd), numRoles, quality).lastInsertRowid);
      for (const r of rows) {
        const cid = Number(insCand.run(reqId, r.channel.name, r.name, r.p.skill_desc, r.j.applied_at, r.tier, r.p.data_class).lastInsertRowid);
        for (const e of r.j.events) {
          const m = e.exited_at ? sla.metrics(baseline.get(e.stage) ?? null, e.entered_at, e.exited_at) : {};
          insEvt.run(cid, e.stage, e.entered_at, e.exited_at ?? null, e.outcome ?? null, e.feedback, m.baseline_sla_days ?? null, m.current_sla_days ?? null, m.sla_delay_days ?? null);
        }
        if (r.j.rejection) { insRej.run(cid, r.j.rejection.stage, r.j.rejection.reason_code, reasons.classify(r.j.rejection.reason_code), r.j.rejection.rejected_at); stats.rejected += 1; }
        if (!r.c.right) stats.wrong_channel += 1;
      }
      stats.requisitions += 1;
      stats.candidates += rows.length;
      stats.accepted += accepted;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  sla.backfill(); // no-op normally; keeps the SLA figures consistent
  return stats;
}

function clearRows() {
  const ids = '(SELECT id FROM requisitions WHERE is_history = 1)';
  const cands = `(SELECT id FROM candidates WHERE req_id IN ${ids})`;
  db.exec(`DELETE FROM rejections WHERE candidate_id IN ${cands};
    DELETE FROM stage_events WHERE candidate_id IN ${cands};
    DELETE FROM candidates WHERE req_id IN ${ids};
    DELETE FROM requisitions WHERE is_history = 1;`);
}

export function clear() {
  db.exec('BEGIN');
  try { clearRows(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
}

const toApi = (r) => ({
  ...reqs.get(r.id),
  candidate_count: r.candidate_count,
  accepted_count: r.accepted_count,
  rejected_count: r.rejected_count,
});

// Historical requisitions with how many candidates each had, how many accepted an offer and how many were rejected.
export function list() {
  const accepted = sla.get().steps.filter((s) => kindOf(s.name) === 'accepted').map((s) => s.name);
  const marks = accepted.map(() => '?').join(',') || "''";
  const rows = db.prepare(`
    SELECT r.id,
      (SELECT COUNT(*) FROM candidates c WHERE c.req_id = r.id) AS candidate_count,
      (SELECT COUNT(*) FROM candidates c JOIN stage_events e ON e.id = (SELECT MAX(id) FROM stage_events WHERE candidate_id = c.id)
        WHERE c.req_id = r.id AND e.stage IN (${marks})) AS accepted_count,
      (SELECT COUNT(*) FROM rejections j JOIN candidates c ON c.id = j.candidate_id WHERE c.req_id = r.id) AS rejected_count
    FROM requisitions r WHERE r.is_history = 1 ORDER BY r.id DESC`).all(...accepted);
  return rows.map(toApi);
}

// Distinct historical (title, role family, level) combinations whose title contains `q`, A-Z; used to suggest titles for a new requisition.
export function titles(q = '', limit = 50) {
  const term = String(q).trim().replace(/[\\%_]/g, (c) => `\\${c}`);
  if (!term) return [];
  return db.prepare(`SELECT title, role_family, level, COUNT(*) AS requisitions FROM requisitions
    WHERE is_history = 1 AND title LIKE ? ESCAPE '\\' GROUP BY title, role_family, level ORDER BY title COLLATE NOCASE, level LIMIT ?`).all(`%${term}%`, limit);
}

export const config = () => ({ defaults: DEFAULTS, max_total: MAX_TOTAL, max_profiles: MAX_PROFILES, titles: { Engineering: Object.keys(ENGINEERING_TITLES), 'Non-Engineering': Object.keys(NON_ENGINEERING_TITLES) } });

export const isHistory = (reqId) => {
  const id = reqs.parseId(reqId);
  return id !== null && Boolean(db.prepare('SELECT 1 FROM requisitions WHERE id = ? AND is_history = 1').get(id));
};
