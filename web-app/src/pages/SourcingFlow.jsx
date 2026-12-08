import React, { useState, useEffect, useCallback, useMemo } from 'react';

import { Link, useSearchParams } from 'react-router-dom';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import useCloseOnEscape from '../utils/useCloseOnEscape';
import { TIMES, label12 } from '../utils/interviewTimes';
import aiIcon from '../images/ai_sparkle_icon.svg';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const EMPTY = { source_channel: '', name: '', skill_desc: '' };

async function get(path) {
  const res = await fetch(path);
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}

async function postCandidate(body) {
  const res = await fetch('/api/candidates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.details = data?.details;
    throw err;
  }
  return data;
}

// One swimlane per main step. Sub-steps are not lanes: a candidate in a sub-step stays in its
// parent's lane, and the sub-step is shown on the card.
export const toStages = (steps) => steps.map((s) => ({ name: s.name, sla_days: s.sla_days, substeps: s.substeps.map((c) => c.name) }));

const daysSince = (iso) => Math.max(0, Math.floor((Date.now() - new Date(iso)) / MS_PER_DAY));

// Time left against the stage SLA, counted in whole days since the candidate entered the stage.
function timeLeft(enteredAt, slaDays) {
  const left = slaDays - daysSince(enteredAt);
  if (left > 1) return { text: `${left} days left`, tone: 'ok' };
  if (left === 1) return { text: '1 day left', tone: 'warn' };
  if (left === 0) return { text: 'Due today', tone: 'warn' };
  return { text: `${-left} ${-left === 1 ? 'day' : 'days'} overdue`, tone: 'late' };
}

// AI helper (KAN-15): a popup to pick the profile quality, review/customize the prompt, then generate.
function AiSkillsetDialog({ req, onClose, onGenerated }) {
  const [meta, setMeta] = useState(null); // { qualities, prompts }
  const [quality, setQuality] = useState('');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useCloseOnEscape(onClose);

  useEffect(() => { get('/api/candidates/skillset-prompts').then(setMeta).catch((e) => setError(e.message)); }, []);

  const choose = (q) => { setQuality(q); setPrompt(meta.prompts[q]); };

  const generate = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/candidates/generate-skillset', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ req_id: req.req_id, quality, prompt }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
      onGenerated(data.skill_desc);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const hint = { 'High Quality': 'matches 80% or more of the job description', 'Medium Quality': 'matches 50% to 80%', 'Low Quality': 'matches less than 50%' };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label="Generate skillset with AI">
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-lg max-h-full overflow-y-auto p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">Generate skillset with AI</h2>
          <div className="text-xs text-gray-500 dark:text-gray-400">Based on the job description of {req.req_id} · {req.title}</div>
        </div>

        <div className="text-sm font-medium">Quality of the profile</div>
        <div className="space-y-1">
          {(meta?.qualities || []).map((q) => (
            <label key={q} className="flex items-center text-sm">
              <input type="radio" name="skillset-quality" className="form-radio" checked={quality === q} onChange={() => choose(q)} />
              <span className="ml-2">{q.replace(' Quality', '')} <span className="text-xs text-gray-500">— {hint[q]}</span></span>
            </label>
          ))}
        </div>

        {quality && (
          <div>
            <label className="block text-xs font-medium mb-1">Prompt (you can customize it; {'{{title}}'}, {'{{role_family}}'}, {'{{level}}'} and {'{{job_description}}'} are filled in from the requisition)</label>
            <textarea className="form-textarea w-full text-xs" rows={10} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </div>
        )}
        {error && <div className="text-xs text-red-500">{error}</div>}

        <div className="flex justify-end gap-2">
          <button type="button" className="btn-sm border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={onClose}>Cancel</button>
          <button type="button" onClick={generate} disabled={busy || !quality || !prompt.trim()} className="btn-sm bg-violet-500 hover:bg-violet-600 text-white disabled:opacity-60">
            {busy ? 'Generating…' : 'Generate'}
          </button>
        </div>
      </div>
    </div>
  );
}

// AI sourcing (KAN-18): pick how many candidates to generate and the High/Medium/Low mix, review the prompt.
function SourceCandidatesDialog({ req, onClose, onDone }) {
  const [meta, setMeta] = useState(null); // { prompt, max_count }
  const [count, setCount] = useState(10);
  const [mix, setMix] = useState({ High: 40, Medium: 40, Low: 20 });
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useCloseOnEscape(onClose, !busy);

  useEffect(() => {
    get('/api/candidates/source-prompt').then((m) => { setMeta(m); setPrompt(m.prompt); }).catch((e) => setError(e.message));
  }, []);

  const max = meta?.max_count || 50;
  const total = mix.High + mix.Medium + mix.Low;
  const countOk = Number.isInteger(count) && count >= 1 && count <= max;
  const setPct = (k) => (e) => setMix((m) => ({ ...m, [k]: Math.max(0, Math.min(100, parseInt(e.target.value, 10) || 0)) }));
  const valid = countOk && total === 100 && prompt.trim() && !busy;

  const run = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/candidates/source', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ req_id: req.req_id, count, mix, prompt }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.details?.req_id || data?.error || `Request failed (${res.status})`);
      onDone(data.candidates.length);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  const hints = { High: 'right channels, matches 80%+ of the job description', Medium: 'mostly right channels, matches 50–80%', Low: 'mostly wrong channels, matches under 50%' };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label="Source candidates with AI">
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-3xl max-h-full overflow-y-auto p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">Source candidates with AI</h2>
          <div className="text-xs text-gray-500 dark:text-gray-400">{req.req_id} · {req.title}</div>
        </div>

        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="src-count">Number of candidates requested (1–{max}); twice as many profiles are generated and spread across the sourcing flow</label>
          <input id="src-count" type="number" min={1} max={max} className="form-input w-28" value={Number.isNaN(count) ? '' : count}
            onChange={(e) => setCount(parseInt(e.target.value, 10))} autoFocus />
        </div>

        <div>
          <div className="text-sm font-medium mb-1">Profile mix (%)</div>
          <div className="space-y-2">
            {['High', 'Medium', 'Low'].map((k) => (
              <div key={k} className="flex items-center gap-3">
                <input type="number" min={0} max={100} className="form-input w-20" aria-label={`${k} percent`} value={mix[k]} onChange={setPct(k)} />
                <div className="text-sm"><span className="font-medium">{k}</span> <span className="text-xs text-gray-500">— {hints[k]}</span></div>
              </div>
            ))}
          </div>
          <div className={`text-xs mt-1 ${total === 100 ? 'text-gray-500' : 'text-red-500'}`}>Total: {total}% {total !== 100 && '(must equal 100%)'}</div>
        </div>

        <div>
          <div className="text-sm font-medium mb-1">Prompt</div>
          <textarea className="form-textarea w-full text-xs" rows={16} aria-label="Prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          <div className="text-[11px] text-gray-500 mt-1">You can customize the prompt. It is used for every candidate; {'{{quality}}'}, {'{{channel}}'}, {'{{title}}'}, {'{{role_family}}'}, {'{{level}}'} and {'{{job_description}}'} are filled in automatically.</div>
        </div>
        {error && <div className="text-xs text-red-500">{error}</div>}
        {busy && <div className="text-xs text-gray-500">Generating {count * 2} candidates with stage notes — this can take a few minutes…</div>}

        <div className="flex justify-end gap-2">
          <button type="button" className="btn-sm border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300 disabled:opacity-60" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" onClick={run} disabled={!valid} className="btn-sm bg-violet-500 hover:bg-violet-600 text-white disabled:opacity-60">
            {busy ? 'Generating…' : 'Source candidates'}
          </button>
        </div>
      </div>
    </div>
  );
}

function CandidateForm({ req, channels, onClose, onSaved }) {
  const [form, setForm] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [saving, setSaving] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  useCloseOnEscape(onClose, !aiOpen); // while the AI popup is open, Esc closes only that popup

  // For now every sourcing channel is offered, regardless of the requisition's role family or level.
  // (Channels carry role_family and levels, so filtering by them can be re-enabled here.)
  const offered = channels;
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    setSubmitError('');
    try {
      await postCandidate({ ...form, req_id: req.req_id });
      onSaved();
    } catch (err) {
      setErrors(err.details || {});
      setSubmitError(err.details ? '' : err.message);
    } finally {
      setSaving(false);
    }
  };

  const err = (k) => errors[k] && <div className="text-xs mt-1 text-red-500">{errors[k]}</div>;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label="New candidate">
      <form onSubmit={submit} className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-lg max-h-full overflow-y-auto p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">New candidate</h2>
          <div className="text-xs text-gray-500 dark:text-gray-400">{req.req_id} · {req.title}</div>
        </div>

        <div>
          <label className="block text-sm font-medium mb-1">Sourcing channel</label>
          <select className="form-select w-full" value={form.source_channel} onChange={set('source_channel')} autoFocus>
            <option value="">Select…</option>
            {offered.map((c) => <option key={c.id}>{c.name}</option>)}
          </select>
          {err('source_channel')}
        </div>

        <div>
          <label className="block text-sm font-medium mb-1">Candidate name</label>
          <input className="form-input w-full" value={form.name} maxLength={100} onChange={set('name')} />
          {err('name')}
        </div>

        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="block text-sm font-medium" htmlFor="skill-desc">Skillset (brief description)</label>
            <button type="button" onClick={() => setAiOpen(true)} aria-haspopup="dialog"
              className="inline-flex items-center gap-1 text-xs font-medium px-2 py-1 rounded-md border border-violet-500/40 text-violet-600 hover:bg-violet-500/10">
              <img src={aiIcon} width={16} height={16} alt="" aria-hidden="true" />
              AI
              <span className="sr-only"> – generate skillset</span>
            </button>
          </div>
          <textarea id="skill-desc" className="form-textarea w-full" rows={4} value={form.skill_desc} onChange={set('skill_desc')} />
          {err('skill_desc')}
        </div>

        {err('req_id')}
        {submitError && <div className="text-sm text-red-500">{submitError}</div>}
        <p className="text-xs text-gray-500 dark:text-gray-400">The candidate starts in the first stage of the flow. A new requisition moves to In-Progress.</p>

        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={saving} className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60">
            {saving ? 'Saving…' : 'Submit candidate'}
          </button>
        </div>
      </form>
      {aiOpen && (
        <AiSkillsetDialog req={req} onClose={() => setAiOpen(false)}
          onGenerated={(text) => { setForm((f) => ({ ...f, skill_desc: text })); setAiOpen(false); }} />
      )}
    </div>
  );
}

const TONES = {
  ok: 'bg-emerald-500/15 text-emerald-600',
  warn: 'bg-amber-500/15 text-amber-600',
  late: 'bg-red-500/15 text-red-600',
};

export function CandidateCard({ c, sla, sub, onOpen, onDragStart, onDragEnd }) {
  const rejected = c.status === 'Rejected';
  const t = sla != null && !rejected ? timeLeft(c.stage_entered_at, sla) : null;
  return (
    <div
      className={`rounded-lg border border-gray-200 dark:border-gray-700/60 bg-white dark:bg-gray-800 p-3 space-y-1.5 shadow-xs cursor-pointer hover:border-violet-500/50 focus-visible:border-violet-500 outline-none ${rejected ? 'opacity-70' : ''}`}
      role="button" tabIndex={0} aria-label={`View details for ${c.name}`}
      draggable={!rejected && Boolean(onDragStart)}
      onClick={() => onOpen(c)}
      onKeyDown={(e) => { if (e.key === 'Enter') onOpen(c); }}
      onDragStart={(e) => { e.dataTransfer.setData('text/plain', c.candidate_id); e.dataTransfer.effectAllowed = 'move'; onDragStart?.(c); }}
      onDragEnd={() => onDragEnd?.()}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="text-sm font-medium text-gray-800 dark:text-gray-100">{c.name}</div>
        <div className="text-[10px] text-gray-400 whitespace-nowrap">{c.candidate_id}</div>
      </div>
      {c.data_quality && <div className="text-[10px] font-medium text-violet-600" title={c.data_class}>{c.data_quality} quality</div>}
      {sub && <div className={`text-[11px] font-medium ${rejected ? 'text-red-500' : 'text-sky-600'}`}>{sub}</div>}
      {rejected && !sub && <div className="text-[11px] font-medium text-red-500">Rejected at {c.stage}</div>}
      <div className="text-xs text-gray-500 dark:text-gray-400 line-clamp-2" title={c.skill_desc}>{c.skill_desc}</div>
      {t && <div className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${TONES[t.tone]}`}>{t.text}</div>}
      <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-gray-400">
        <span>{c.source_channel}</span>
        <span>Applied {new Date(c.applied_at).toLocaleDateString()}</span>
      </div>
    </div>
  );
}

// Next working day (Monday to Friday) after today, as YYYY-MM-DD: where the interview date starts.
function nextWorkingDay() {
  const d = new Date();
  do { d.setDate(d.getDate() + 1); } while ([0, 6].includes(d.getDay()));
  return d.toLocaleDateString('en-CA');
}

// Mandatory feedback for moving a candidate forward or rejecting. Cancel leaves the candidate where it is.
// Moving to an interview step also needs an available interviewer of the right type and a time slot (KAN-41); with nobody available the
// candidate cannot move and only the comments are saved.
function FeedbackDialog({ action, onClose, onDone }) {
  const { mode, candidate, toStage } = action;
  const [feedback, setFeedback] = useState('');
  const [reasonCd, setReasonCd] = useState('');
  const [reasons, setReasons] = useState([]);
  const [slot, setSlot] = useState({ date: nextWorkingDay(), from: '10:00', to: '11:00' });
  const [opts, setOpts] = useState(null);           // what the server says about the interview at the next step
  const [interviewerId, setInterviewerId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useCloseOnEscape(onClose);
  const reject = mode === 'reject';

  // The reject reason codes that apply to this stage (Settings: reject_reasons table).
  useEffect(() => {
    if (!reject) return;
    fetch(`/api/reject-reasons?stage=${encodeURIComponent(candidate.stage)}`).then((r) => (r.ok ? r.json() : { reasons: [] })).then((d) => setReasons(d.reasons)).catch(() => setReasons([]));
  }, [reject, candidate.stage]);

  // Who can interview at the next step for the chosen slot: only available interviewers of the right type are listed.
  useEffect(() => {
    if (reject) return undefined;
    let live = true;
    const q = new URLSearchParams({ date: slot.date, from: slot.from, to: slot.to });
    fetch(`/api/candidates/${candidate.candidate_id}/interview-options?${q}`).then((r) => (r.ok ? r.json() : null)).then((o) => {
      if (!live || !o) return;
      setOpts(o);
      setInterviewerId((cur) => (o.interviewers.some((i) => i.interviewer_id === cur) ? cur : ''));
    }).catch(() => {});
    return () => { live = false; };
  }, [reject, candidate.candidate_id, slot.date, slot.from, slot.to]);

  const needsInterviewer = !reject && Boolean(opts?.required);
  const noneAvailable = needsInterviewer && opts.interviewers.length === 0;

  const failure = (data, res) => data?.details?.feedback || data?.details?.reason_cd || data?.details?.interviewer_id || data?.details?.interview_date || data?.details?.interview_from
    || data?.details?.interview_to || data?.error || `Request failed (${res.status})`;

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = reject ? { feedback, reason_cd: reasonCd }
        : needsInterviewer ? { feedback, interviewer_id: interviewerId, interview_date: slot.date, interview_from: slot.from, interview_to: slot.to } : { feedback };
      const res = await fetch(`/api/candidates/${candidate.candidate_id}/${reject ? 'reject' : 'advance'}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(failure(data, res));
      onDone();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  // With nobody available the candidate stays where they are; only the interview comments are saved.
  const saveCommentsOnly = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/candidates/${candidate.candidate_id}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ feedback }) });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(failure(data, res));
      onDone(`Comments saved for ${candidate.name}. They were not moved to ${toStage} because no ${opts.interviewer_type} interviewer is available.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label={reject ? 'Reject candidate' : 'Move candidate'}>
      <form onSubmit={submit} className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-md p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">{reject ? 'Reject candidate' : 'Move to next step'}</h2>
          <div className="text-sm text-gray-600 dark:text-gray-300 mt-1">
            {reject
              ? <>Reject <strong>{candidate.name}</strong> at <strong>{candidate.stage}</strong>.</>
              : <>Move <strong>{candidate.name}</strong> from <strong>{candidate.stage}</strong> to <strong>{toStage}</strong>.</>}
          </div>
        </div>
        {reject && (
          <div>
            <label className="block text-sm font-medium mb-1" htmlFor="reason_cd">Reject reason <span className="text-red-500">*</span></label>
            <select id="reason_cd" className="form-select w-full" value={reasonCd} onChange={(e) => setReasonCd(e.target.value)} autoFocus>
              <option value="">Choose a reason…</option>
              {reasons.map((r) => <option key={r.code} value={r.code}>{r.code} · {r.label}</option>)}
            </select>
          </div>
        )}
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="feedback">Feedback <span className="text-red-500">*</span></label>
          <textarea id="feedback" className="form-textarea w-full" rows={4} maxLength={2000} value={feedback} onChange={(e) => setFeedback(e.target.value)}
            placeholder={reject ? 'Add detail to the reason above' : 'Descriptive feedback on this stage'} autoFocus={!reject} />
        </div>
        {needsInterviewer && (
          <fieldset className="space-y-3 rounded-lg border border-gray-200 dark:border-gray-700/60 p-3">
            <legend className="px-1 text-sm font-medium text-gray-800 dark:text-gray-100">Interview at {toStage}</legend>
            <div className="text-xs text-gray-500 dark:text-gray-400">Choose a time (Pacific time, 8:00 AM to 5:00 PM) and then one of the available <strong>{opts.interviewer_type}</strong> interviewers.</div>
            <div className="grid grid-cols-[1fr_auto_auto] gap-2">
              <div>
                <label className="block text-xs font-medium mb-1" htmlFor="iv-date">Date <span className="text-red-500">*</span></label>
                <input id="iv-date" type="date" className="form-input w-full" min="2020-01-01" max="2099-12-31" value={slot.date} onChange={(e) => setSlot((x) => ({ ...x, date: e.target.value }))} />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1" htmlFor="iv-from">From <span className="text-red-500">*</span></label>
                <select id="iv-from" className="form-select" value={slot.from} onChange={(e) => setSlot((x) => ({ ...x, from: e.target.value, to: x.to <= e.target.value ? (TIMES[TIMES.indexOf(e.target.value) + 1] ?? x.to) : x.to }))}>
                  {TIMES.slice(0, -1).map((t) => <option key={t} value={t}>{label12(t)}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1" htmlFor="iv-to">To <span className="text-red-500">*</span></label>
                <select id="iv-to" className="form-select" value={slot.to} onChange={(e) => setSlot((x) => ({ ...x, to: e.target.value }))}>
                  {TIMES.filter((t) => t > slot.from).map((t) => <option key={t} value={t}>{label12(t)}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium mb-1" htmlFor="iv-person">Interviewer <span className="text-red-500">*</span></label>
              <select id="iv-person" className="form-select w-full" value={interviewerId} onChange={(e) => setInterviewerId(e.target.value)} disabled={noneAvailable}>
                <option value="">{noneAvailable ? 'No interviewer available' : `Choose an available ${opts.interviewer_type} interviewer…`}</option>
                {opts.interviewers.map((i) => <option key={i.interviewer_id} value={i.interviewer_id}>{i.name} ({i.interviewer_id})</option>)}
              </select>
              {!noneAvailable && <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">{opts.interviewers.length} of {opts.interviewers_of_type} {opts.interviewer_type} interviewers are available for this slot.</div>}
            </div>
            {noneAvailable && (
              <div className="rounded-lg px-3 py-2 text-sm bg-amber-500/10 text-amber-700 dark:text-amber-400" role="status">
                {opts.problem ? `${opts.problem[0].toUpperCase()}${opts.problem.slice(1)}.`
                  : opts.interviewers_of_type === 0 ? `There are no ${opts.interviewer_type} interviewers. Add some under Settings → Interviewers → List of Interviewers.`
                  : `No ${opts.interviewer_type} interviewer is available for this slot.`}
                {' '}{opts.problem || opts.interviewers_of_type === 0 ? '' : 'Try another date or time. '}The candidate cannot move to the next step without an interviewer; only your comments can be saved.
              </div>
            )}
          </fieldset>
        )}
        {error && <div className="text-sm text-red-500" role="alert">{error}</div>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={onClose}>Cancel</button>
          {noneAvailable && (
            <button type="button" disabled={busy || !feedback.trim()} onClick={saveCommentsOnly}
              className="btn border-violet-500/40 text-violet-600 hover:bg-violet-500/10 disabled:opacity-60">{busy ? 'Saving…' : 'Save comments only'}</button>
          )}
          <button type="submit" disabled={busy || !feedback.trim() || (reject && !reasonCd) || (!reject && !opts) || (needsInterviewer && !interviewerId)}
            className={`btn text-white disabled:opacity-60 ${reject ? 'bg-red-500 hover:bg-red-600' : 'bg-violet-500 hover:bg-violet-600'}`}>
            {busy ? 'Saving…' : reject ? 'Reject' : 'Move'}
          </button>
        </div>
      </form>
    </div>
  );
}

export function CandidateDetails({ candidateId, nextStage, canAct, onClose, onMove, onReject }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState('');
  useCloseOnEscape(onClose);
  useEffect(() => { get(`/api/candidates/${candidateId}`).then(setD).catch((e) => setError(e.message)); }, [candidateId]);

  const fmt = (iso) => (iso ? new Date(iso).toLocaleString() : '—');
  const row = (label, value) => (
    <div className="grid grid-cols-3 gap-2 text-sm"><div className="text-gray-500 dark:text-gray-400">{label}</div><div className="col-span-2 text-gray-800 dark:text-gray-100">{value}</div></div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" onClick={onClose}>
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-xl max-h-[85vh] flex flex-col" role="dialog" aria-modal="true" aria-label="Candidate details" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-4 px-6 py-4 border-b border-gray-100 dark:border-gray-700/60">
          <div>
            <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">{d?.name || 'Candidate'}</h2>
            <div className="text-xs text-gray-500 dark:text-gray-400">{candidateId}{d && ` · ${d.req_id}`}</div>
          </div>
          <button className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 text-xl leading-none" onClick={onClose} aria-label="Close">×</button>
        </div>

        <div className="overflow-y-auto px-6 py-4 space-y-4">
          {error && <div className="text-sm text-red-500">{error}</div>}
          {!d && !error && <div className="text-sm">Loading…</div>}
          {d && (
            <>
              <div className="space-y-2">
                {row('Status', d.status === 'Rejected' ? <span className="text-red-500 font-medium">Rejected at {d.stage}</span> : `Active · ${d.stage}`)}
                {row('Sourcing channel', d.source_channel)}
                {row('Applied', fmt(d.applied_at))}
                {row('Entered stage', fmt(d.stage_entered_at))}
                {row('Skillset', <span className="whitespace-pre-wrap">{d.skill_desc}</span>)}
                {d.data_quality && row('Data quality', d.data_quality)}
                {d.data_quality && row('Data class', <span className="whitespace-pre-wrap">{d.data_class}</span>)}
                {d.rejection?.reason_cd && row('Reject reason code', <span><strong>{d.rejection.reason_cd}</strong> · {d.rejection.reason_label}</span>)}
                {d.rejection && row('Rejection note', <span className="whitespace-pre-wrap">{d.rejection.reason_code}</span>)}
              </div>
              {d.interviews?.length > 0 && (
                <div>
                  <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100 mb-2">Interviews</h3>
                  <ul className="space-y-2">
                    {d.interviews.map((v, i) => (
                      <li key={i} className="rounded-lg border border-gray-100 dark:border-gray-700/60 p-3 text-sm">
                        <div className="font-medium text-gray-800 dark:text-gray-100">{v.stage}</div>
                        <div className="text-xs text-gray-500 dark:text-gray-400">{v.interviewer_name} ({v.interviewer_id}, {v.interview_type}) · {new Date(`${v.starts_at.slice(0, 10)}T00:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}, {label12(v.starts_at.slice(11, 16))} to {label12(v.ends_at.slice(11, 16))} PST</div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {d.comments?.length > 0 && (
                <div>
                  <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100 mb-2">Comments saved without moving</h3>
                  <ul className="space-y-2">
                    {d.comments.map((c, i) => (
                      <li key={i} className="rounded-lg border border-gray-100 dark:border-gray-700/60 p-3 text-sm">
                        <div className="text-xs text-gray-500 dark:text-gray-400">{c.stage} · {fmt(c.created_at)}</div>
                        <div className="text-xs mt-1 text-gray-700 dark:text-gray-300 whitespace-pre-wrap">{c.comment}</div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div>
                <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100 mb-2">Stage history</h3>
                <ol className="space-y-2">
                  {d.history.map((h, i) => (
                    <li key={i} className="rounded-lg border border-gray-100 dark:border-gray-700/60 p-3 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-gray-800 dark:text-gray-100">{h.stage}</span>
                        <span className={`text-xs font-medium ${h.outcome === 'Rejected' ? 'text-red-500' : h.outcome === 'Approved' ? 'text-emerald-600' : 'text-sky-600'}`}>{h.outcome || 'In progress'}</span>
                      </div>
                      <div className="text-xs text-gray-500 dark:text-gray-400">{fmt(h.entered_at)}{h.exited_at ? ` → ${fmt(h.exited_at)}` : ''}</div>
                      {h.baseline_sla_days != null && h.current_sla_days != null && (
                        <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">
                          SLA baseline {h.baseline_sla_days}d · current {h.current_sla_days}d ·{' '}
                          {h.sla_delay_days > 0 ? <span className="text-red-500 font-medium">delayed {h.sla_delay_days}d</span> : <span className="text-emerald-600 font-medium">no delay</span>}
                        </div>
                      )}
                      {h.feedback && <div className="text-xs mt-1 text-gray-700 dark:text-gray-300 whitespace-pre-wrap">{h.feedback}</div>}
                    </li>
                  ))}
                </ol>
              </div>
            </>
          )}
        </div>

        {d && d.status === 'Active' && canAct && (
          <div className="flex justify-end gap-2 px-6 py-4 border-t border-gray-100 dark:border-gray-700/60">
            <button className="btn border-red-500/40 text-red-500 hover:bg-red-500/10" onClick={() => onReject(d)}>Reject</button>
            <button className="btn bg-violet-500 hover:bg-violet-600 text-white disabled:opacity-60" disabled={!nextStage(d)}
              title={nextStage(d) ? undefined : 'This is the final stage'} onClick={() => onMove(d)}>
              {nextStage(d) ? `Move to ${nextStage(d)}` : 'Final stage'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function SourcingFlow() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [requisitions, setRequisitions] = useState([]);
  const [stages, setStages] = useState([]);
  const [channels, setChannels] = useState([]);
  const [candidates, setCandidates] = useState([]);
  const [searchParams, setSearchParams] = useSearchParams();
  const selected = searchParams.get('req') || '';
  const setSelected = (v) => setSearchParams(v ? { req: v } : {}, { replace: true });
  const [hasRun, setHasRun] = useState(false); // at least one agent run exists, so the Dashboard has something to show
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [openId, setOpenId] = useState(null);      // candidate whose details are shown
  const [action, setAction] = useState(null);       // { mode: 'advance' | 'reject', candidate, toStage }
  const [dragging, setDragging] = useState(null);   // candidate being dragged
  const [notice, setNotice] = useState('');

  const loadBase = useCallback(async () => {
    try {
      const [reqs, sla, ch] = await Promise.all([get('/api/requisitions'), get('/api/sla-targets'), get('/api/sourcing-channels')]);
      setRequisitions(reqs);
      setStages(toStages(sla.steps));
      setChannels(ch.channels);
      setError('');
    } catch (e) {
      setError(`Could not load data: ${e.message}. Is the middleware running (cd middleware && npm start)?`);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { loadBase(); }, [loadBase]);

  const loadCandidates = useCallback(async (reqId) => {
    if (!reqId) return setCandidates([]);
    try { setCandidates(await get(`/api/candidates?req_id=${reqId}`)); } catch (e) { setError(e.message); }
  }, []);
  useEffect(() => { loadCandidates(selected); }, [selected, loadCandidates]);

  const isActive = (r) => r.status === 'New' || r.status === 'In-Progress';
  useEffect(() => { get('/api/dashboard/runs').then((r) => setHasRun(Array.isArray(r) && r.length > 0)).catch(() => setHasRun(false)); }, []);

  const req = requisitions.find((r) => r.req_id === selected);
  // Dropdown offers active requisitions, plus the one opened from the Requisitions page even if it is no longer active.
  const choices = requisitions.filter((r) => isActive(r) || r.req_id === selected);

  // Candidates whose stage is no longer in the configured flow (e.g. a step was renamed or removed).
  const known = useMemo(() => new Set(stages.flatMap((s) => [s.name, ...s.substeps])), [stages]);
  const active = candidates.filter((c) => c.status === 'Active');
  const rejectedAll = candidates.filter((c) => c.status === 'Rejected');
  // Rejected candidates stay in their lane (at the rejection step); only those off the flow go to a Rejected column.
  const rejectedList = rejectedAll.filter((c) => !known.has(c.stage));
  const orphaned = active.filter((c) => !known.has(c.stage));

  // Linear flow: each main step followed by its sub-steps.
  // Next MAIN step; sub-steps (e.g. rejection steps) are optional side steps, reached via subStages.
  const nextStage = (c) => { const i = laneOf(c.stage); return i >= 0 ? stages[i + 1]?.name : undefined; };
  const laneOf = (name) => stages.findIndex((s) => s.name === name || s.substeps.includes(name));
  const canAct = Boolean(req && isActive(req));

  const startMove = (c) => { setOpenId(null); setAction({ mode: 'advance', candidate: c, toStage: nextStage(c) }); };
  const startReject = (c) => { setOpenId(null); setAction({ mode: 'reject', candidate: c }); };

  // Dropping on a lane moves a candidate only to its immediate next step, if that step belongs to the lane.
  const dropOnLane = (laneIndex) => {
    const c = dragging;
    setDragging(null);
    if (!c) return;
    const to = nextStage(c);
    if (!to) return setNotice(`${c.name} is already at the final stage.`);
    if (laneOf(to) !== laneIndex) return setNotice(`${c.name} can only move to the next step: ${to}.`);
    setNotice('');
    setAction({ mode: 'advance', candidate: c, toStage: to });
  };
  const dropOnReject = () => {
    const c = dragging;
    setDragging(null);
    if (c) { setNotice(''); setAction({ mode: 'reject', candidate: c }); }
  };

  const actionDone = async (message) => {
    setAction(null);
    setNotice(typeof message === 'string' ? message : '');
    await loadCandidates(selected);
  };

  const sourced = async (n) => {
    setShowSource(false);
    setNotice(`Sourced ${n} candidate${n === 1 ? '' : 's'} with AI.`);
    await Promise.all([loadBase(), loadCandidates(selected)]);
  };

  const saved = async () => {
    setShowForm(false);
    await Promise.all([loadBase(), loadCandidates(selected)]); // requisition status may have changed
  };

  const col = 'w-72 shrink-0 rounded-xl bg-gray-50 dark:bg-gray-900/40 p-3 min-h-[60vh]';

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      <div className="relative flex flex-col flex-1 overflow-y-auto overflow-x-hidden">
        <Header sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
        <main className="grow">
          <div className="px-4 sm:px-6 lg:px-8 py-8 w-full max-w-9xl mx-auto">
            <div className="sm:flex sm:justify-between sm:items-center mb-6">
              <div>
                <h1 className="text-2xl md:text-3xl text-gray-800 dark:text-gray-100 font-bold">Sourcing Flow</h1>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Candidates across the sourcing stages for a requisition.</p>
              </div>
              <div className="flex gap-2 mt-4 sm:mt-0">
              <button className="btn inline-flex items-center gap-1.5 border-violet-500/40 text-violet-600 hover:bg-violet-500/10 disabled:opacity-60"
                disabled={!req || !isActive(req) || stages.length === 0} onClick={() => setShowSource(true)} aria-haspopup="dialog"
                title={!req ? 'Select a requisition first' : !isActive(req) ? `This requisition is ${req.status}; candidates can't be added` : stages.length === 0 ? 'Define SLA Targets first' : undefined}>
                <img src={aiIcon} width={16} height={16} alt="" aria-hidden="true" />
                Source Candidates
              </button>
              <button className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60"
                disabled={!req || !isActive(req) || stages.length === 0} onClick={() => setShowForm(true)}
                title={!req ? 'Select a requisition first' : !isActive(req) ? `This requisition is ${req.status}; candidates can't be added` : stages.length === 0 ? 'Define SLA Targets first' : undefined}>
                + New candidate
              </button>
              </div>
            </div>

            {error && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600" role="alert">{error}</div>}
            {!loading && !error && stages.length === 0 && (
              <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-amber-500/10 text-amber-600">No sourcing stages are defined yet. Add them under Settings → Sourcing → SLA Targets.</div>
            )}

            <div className="mb-6">
              <div className="flex items-end justify-between gap-4">
                <div className="grow max-w-xl">
                  <label className="block text-sm font-medium mb-1" htmlFor="req-select">Requisition</label>
                  <select id="req-select" className="form-select w-full" value={selected} onChange={(e) => setSelected(e.target.value)} disabled={loading}>
                    <option value="">{choices.length ? 'Select an active requisition…' : 'No active requisitions'}</option>
                    {choices.map((r) => <option key={r.req_id} value={r.req_id}>{r.req_id} · {r.title} ({r.status})</option>)}
                  </select>
                </div>
                <div className="flex shrink-0 gap-2">
                {selected && hasRun
                  ? <Link to={`/?req=${encodeURIComponent(selected)}`} className="btn shrink-0 border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300 hover:border-gray-300 dark:hover:border-gray-600">Dashboard</Link>
                  : <button type="button" disabled className="btn shrink-0 border-gray-200 dark:border-gray-700/60 text-gray-400 dark:text-gray-600 cursor-not-allowed" title={selected ? 'No agent run yet, so the Dashboard has nothing to show' : 'Select a requisition first'}>Dashboard</button>}
                <Link to="/sourcing/requisition" className="btn shrink-0 border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300 hover:border-gray-300 dark:hover:border-gray-600">
                  View all Requisition
                </Link>
                </div>
              </div>
              {req && (
                <div className="text-xs mt-2 text-gray-500 dark:text-gray-400">
                  {req.role_family} · {req.level} · {req.num_roles} {req.num_roles === 1 ? 'role' : 'roles'} · {active.length} active · {rejectedAll.length} rejected
                </div>
              )}
            </div>

            {notice && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-amber-500/10 text-amber-600" role="status">{notice}</div>}

            {req && stages.length > 0 && (
              <>
                {dragging && canAct && (
                  <div
                    className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 w-96 max-w-[90vw] rounded-xl border-2 border-dashed border-red-500/60 bg-white dark:bg-gray-800 text-red-500 text-sm font-medium text-center py-4 shadow-lg"
                    onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); dropOnReject(); }}
                  >
                    Drop here to reject {dragging.name}
                  </div>
                )}
                <div className="flex items-stretch gap-3 overflow-x-auto pb-4" aria-label="Candidates by stage">
                  {stages.map((s, i) => {
                    const inStage = [...active, ...rejectedAll].filter((c) => c.stage === s.name || s.substeps.includes(c.stage));
                    const target = dragging && nextStage(dragging) && laneOf(nextStage(dragging)) === i;
                    return (
                      <section key={`${s.name}-${i}`} className={`${col} ${target ? 'ring-2 ring-violet-500/60' : ''}`} aria-label={s.name}
                        onDragOver={(e) => { if (dragging) e.preventDefault(); }} onDrop={(e) => { e.preventDefault(); dropOnLane(i); }}>
                        <div className="flex items-baseline justify-between mb-3">
                          <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-100">{s.name}</h2>
                          <div className="text-xs text-gray-500 whitespace-nowrap">{inStage.length} · SLA {s.sla_days}d</div>
                        </div>
                        <div className="space-y-2">
                          {inStage.map((c) => (
                            <CandidateCard key={c.candidate_id} c={c} sla={s.sla_days} sub={c.stage !== s.name ? c.stage : null}
                              onOpen={(x) => setOpenId(x.candidate_id)}
                              onDragStart={canAct ? (x) => setTimeout(() => setDragging(x), 0) : undefined} onDragEnd={() => setDragging(null)} />
                          ))}
                          {inStage.length === 0 && <div className="text-xs text-gray-400 py-2">No candidates</div>}
                        </div>
                      </section>
                    );
                  })}
                  {orphaned.length > 0 && (
                    <section className={col} aria-label="Other stages">
                      <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-100 mb-1">Other</h2>
                      <div className="text-[11px] text-gray-400 mb-3">Stage no longer in the flow</div>
                      <div className="space-y-2">
                        {orphaned.map((c) => (
                          <div key={c.candidate_id}>
                            <div className="text-[11px] text-gray-400 mb-0.5">{c.stage}</div>
                            <CandidateCard c={c} onOpen={(x) => setOpenId(x.candidate_id)} />
                          </div>
                        ))}
                      </div>
                    </section>
                  )}
                  {rejectedList.length > 0 && (
                    <section className={`${col} bg-red-500/5`} aria-label="Rejected">
                      <div className="flex items-baseline justify-between mb-3">
                        <h2 className="text-sm font-semibold text-red-500">Rejected</h2>
                        <div className="text-xs text-gray-500">{rejectedList.length}</div>
                      </div>
                      <div className="space-y-2">
                        {rejectedList.map((c) => <CandidateCard key={c.candidate_id} c={c} onOpen={(x) => setOpenId(x.candidate_id)} />)}
                      </div>
                    </section>
                  )}
                </div>
              </>
            )}
          </div>
        </main>
      </div>

      {openId && (
        <CandidateDetails candidateId={openId} nextStage={nextStage} canAct={canAct}
          onClose={() => setOpenId(null)} onMove={startMove} onReject={startReject} />
      )}
      {action && <FeedbackDialog action={action} onClose={() => setAction(null)} onDone={actionDone} />}
      {showSource && req && <SourceCandidatesDialog req={req} onClose={() => setShowSource(false)} onDone={sourced} />}
      {showForm && req && <CandidateForm req={req} channels={channels} onClose={() => setShowForm(false)} onSaved={saved} />}
    </div>
  );
}

export default SourcingFlow;
