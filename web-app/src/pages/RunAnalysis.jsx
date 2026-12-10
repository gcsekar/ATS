import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import useCloseOnEscape from '../utils/useCloseOnEscape';
import { Linkified as L, RequisitionLink, Pill, TRUST_TONE, Stat, TrustBadge, api, card, h2, pctText, plural, sub, usdText, when } from '../partials/dashboard/shared';

// KAN-45: Run Analysis and Run Summary (KAN-35, KAN-36) moved off the Dashboard onto their own page. Behaviour is unchanged.

// Minutes from start to finish, one decimal ("—" while the run is still going or when no end time was recorded).
const runMinutes = (r) => {
  const ms = r.finished_at && r.started_at ? new Date(r.finished_at) - new Date(r.started_at) : NaN;
  return Number.isFinite(ms) && ms >= 0 ? `${(ms / 60000).toFixed(1)} min` : '—';
};

function Spark({ values, label }) {
  const pts = values.map((v, i) => (v === null ? null : [values.length === 1 ? 50 : (i / (values.length - 1)) * 100, 28 - (v / 100) * 26 - 1])).filter(Boolean);
  return (
    <svg viewBox="0 0 100 28" className="w-28 h-8" role="img" aria-label={`${label}: ${values.map(pctText).join(', ')}`}>
      <polyline points={pts.map((p) => p.join(',')).join(' ')} fill="none" stroke="currentColor" strokeWidth="1.5" className="text-violet-500" />
      {pts.map((p, i) => <circle key={i} cx={p[0]} cy={p[1]} r="1.8" className="fill-violet-500" />)}
    </svg>
  );
}

// "panel_load" -> "Panel Load"; the Rejection Reason agent's id is rejection_pattern.
const AGENT_NAMES = { rejection_pattern: 'Rejection Reason' };
const agentName = (id) => AGENT_NAMES[id] ?? String(id ?? '').split(/[_\s]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

function Verdict({ ok, yes, no }) {
  return <Pill tone={ok ? 'ok' : 'bad'}>{ok ? '✓' : '✕'} {ok ? yes : no}</Pill>;
}

function InsightRow({ i }) {
  const j = i.judgment, c = i.agent_check;
  const claims = j?.unsupported_claims ?? [];
  return (
    <div className={`${card} p-3 mb-3`}>
      <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
        <Pill>{agentName(i.agent)}</Pill>{i.req_id && <Pill><RequisitionLink id={i.req_id} /></Pill>}<span className={sub}>Confidence {i.confidence_level}</span>
      </div>
      <p className="text-sm text-gray-800 dark:text-gray-100"><L text={i.recommendation} /></p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {j ? (
          <>
            <Verdict ok={j.actionable} yes="Actionable" no="Not actionable" />
            <Verdict ok={j.grounded} yes="Backed by data" no="Not backed by data" />
            {claims.length === 0 ? <Pill tone="ok">✓ No unsupported claims</Pill> : <Pill tone="warn">⚠ {plural(claims.length, 'unsupported claim')}</Pill>}
          </>
        ) : <Pill>Not judged</Pill>}
        {c ? <Pill tone={c.supported === null ? 'neutral' : c.supported ? 'ok' : 'warn'}>Agent’s own check: {c.supported === null ? 'could not run' : c.supported ? 'passed' : `${plural(c.issues.length, 'issue')} found`}</Pill> : <Pill>No own check</Pill>}
      </div>
      <details className="mt-3 text-sm">
        <summary className="cursor-pointer text-violet-600">View reasons and evidence</summary>
        <div className="mt-2 space-y-2 text-gray-700 dark:text-gray-300">
          {j && <p><strong>Actionable:</strong> <L text={j.actionable_reason} /> <strong>Backed by data:</strong> <L text={j.grounded_reason} /></p>}
          {claims.length > 0 && <div><strong>Unsupported claims</strong><ul className="list-disc pl-5">{claims.map((x, k) => <li key={k}><L text={x} /></li>)}</ul></div>}
          {c?.issues?.length > 0 && <div><strong>Issues found by the agent’s own check</strong><ul className="list-disc pl-5">{c.issues.map((x, k) => <li key={k}><L text={x} /></li>)}</ul></div>}
          <p className={sub}>{plural(i.evidence_count, 'evidence item')} cited · model {i.model ?? '—'} · {usdText(i.cost_usd)} · {i.latency_ms ? `${(i.latency_ms / 1000).toFixed(1)} s` : '—'}</p>
        </div>
      </details>
    </div>
  );
}

// Name and notes for a run, kept for future reference (shown in the Run drop-down and under it).
function RunNotesForm({ run, onClose, onSaved }) {
  const [name, setName] = useState(run.name ?? '');
  const [notes, setNotes] = useState(run.notes ?? '');
  const [errors, setErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [saving, setSaving] = useState(false);
  useCloseOnEscape(onClose);

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    setSubmitError('');
    try {
      await api(`/api/dashboard/runs/${encodeURIComponent(run.run_id)}`, { method: 'PATCH', body: JSON.stringify({ name, notes }) });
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label="Name and notes for this run">
      <form onSubmit={submit} className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-lg p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">Name and notes</h2>
          <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">Run {run.run_id} · started {when(run.started_at)}</div>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="run-name">Name</label>
          <input id="run-name" className="form-input w-full" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. After job description rewrite" autoFocus />
          <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">Shown in the Run drop-down instead of the date. Leave empty to use the date.</div>
          {err('name')}
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="run-notes">Notes</label>
          <textarea id="run-notes" className="form-textarea w-full" rows={5} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)}
            placeholder="What changed before this run, why you ran it, what you noticed…" />
          {err('notes')}
        </div>
        {submitError && <div className="text-sm text-red-500" role="alert">{submitError}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={saving} className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60">{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </div>
  );
}

// ---------- Run Summary (KAN-36): every run on one table, newest first ----------

const shortDateTime = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '—');
const RUN_STATUS_TONE = { completed: 'ok', partial: 'warn', failed: 'bad', running: 'neutral' };

function RunSummary({ onOpen }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [renaming, setRenaming] = useState(null); // the run whose name and notes are being edited
  const [showLlms, setShowLlms] = useState(false); // the models used are shown only when asked for

  const load = useCallback(() => api('/api/dashboard/runs/summary').then((r) => { setRows(r); setError(''); }).catch((e) => setError(e.message)), []);
  useEffect(() => { load(); }, [load]);

  const remove = async (r) => {
    const label = r.name ? `“${r.name}” (${r.run_id})` : r.run_id;
    if (!window.confirm(`Delete run ${label}? This permanently deletes the run with its ${plural(r.insights, 'insight')}, the run-level judgment and your notes. This cannot be undone.`)) return;
    setBusy(r.run_id);
    try { await api(`/api/dashboard/runs/${encodeURIComponent(r.run_id)}`, { method: 'DELETE' }); await load(); }
    catch (e) { setError(e.details ? Object.values(e.details).join('; ') : e.message); }
    finally { setBusy(''); }
  };

  const th = 'px-3 py-1.5 text-left font-semibold whitespace-nowrap';
  if (!rows && !error) return <p className="text-sm text-gray-500">Loading runs…</p>;
  return (
    <>
      {error && <div className="mb-3 px-4 py-2 rounded-lg text-sm bg-red-500/10 text-red-600" role="alert">{error}</div>}
      <details className={`${card} p-3 mb-3 text-sm`}>
        <summary className="cursor-pointer font-medium text-gray-800 dark:text-gray-100">What do Actionable, Grounded and Agent passing checks mean?</summary>
        <div className="mt-3 grid md:grid-cols-3 gap-4 text-gray-700 dark:text-gray-300">
          <div>
            <div className="font-semibold text-gray-800 dark:text-gray-100">Actionable</div>
            <p className="mt-1">Is it <em>useful</em>? Does the insight tell a recruiter or hiring manager something concrete to do (a named stage, channel, candidate or change, with a next step), rather than a vague or obvious observation?</p>
            <p className={`${sub} mt-1`}>Who decides: the orchestrator judge, one model that reads every insight in the run. Shown as the share of the run's insights judged actionable.</p>
          </div>
          <div>
            <div className="font-semibold text-gray-800 dark:text-gray-100">Grounded</div>
            <p className="mt-1">Is it <em>true to the data</em>? Is every figure, stage, channel and candidate it names backed by the evidence it cites and by the requisition's facts? Computed figures count for more than remarks.</p>
            <p className={`${sub} mt-1`}>Who decides: the same orchestrator judge. Shown as the share of insights judged grounded.</p>
          </div>
          <div>
            <div className="font-semibold text-gray-800 dark:text-gray-100">Agent passing checks</div>
            <p className="mt-1">Did the agent's <em>own second opinion</em> pass? After an agent writes an insight, a separate validation model, chosen for that agent, checks it against the same data the agent saw and reports any material problem.</p>
            <p className={`${sub} mt-1`}>Who decides: each agent's own validator, one check per insight. Shown as the share of those checks with no problem; checks that could not run are not counted.</p>
          </div>
        </div>
        <p className={`${sub} mt-3`}>
          They measure different things, so they can disagree. Grounded and Agent passing checks are both about whether the insight is supported by the data, but they are separate opinions: the agent's validator checks one insight in isolation, while the judge sees the whole run.
          Actionable is about usefulness: an insight can be accurate and still not actionable (true but vague). Read Actionable and Grounded together: high on both means the run can be acted on; high Grounded with low Actionable means accurate but not much to do.
        </p>
      </details>
      <div className="mb-2 flex justify-end">
        <button type="button" className="btn-sm border-gray-200 dark:border-gray-700/60 text-violet-600" aria-pressed={showLlms} onClick={() => setShowLlms((v) => !v)}>
          {showLlms ? 'Hide LLMs' : 'Show LLMs (run / validation)'}
        </button>
      </div>
      <div className={`${card} overflow-auto max-h-[75vh]`}>
        <table className="table-auto w-full text-sm">
          <thead className="sticky top-0 z-10 bg-white dark:bg-gray-800 shadow-[0_1px_0_0_rgb(229,231,235)] dark:shadow-[0_1px_0_0_rgba(55,65,81,0.6)] text-xs uppercase text-gray-500 dark:text-gray-400">
            <tr><th className={th}>Run date</th><th className={th}>Run name</th><th className={th}>Run notes</th><th className={th} title="Minutes from the start to the end of the run">Run time</th><th className={th}>Cost</th><th className={th}>Status</th><th className={th} title="The orchestrator judge's verdict: does the insight tell you something concrete to do?">Actionable</th><th className={th} title="The orchestrator judge's verdict: is every figure and name in the insight backed by the data it cites?">Grounded</th><th className={th} title="Each agent's own validator: share of its independent checks that found no material problem">Agent passing checks</th>{showLlms && <th className={th}>LLMs (run / validation)</th>}<th className={th}>Action</th></tr>
          </thead>
          <tbody>
            {(rows ?? []).map((r) => (
              <tr key={r.run_id} className="border-b border-gray-100 dark:border-gray-700/60 align-top">
                <td className="px-3 py-2 whitespace-nowrap">
                  <button className="text-violet-600 hover:underline" onClick={() => onOpen(r.run_id)} title="Open this run in Run Analysis">{shortDateTime(r.started_at)}</button>
                  <div className={sub}>{plural(r.insights, 'insight')}</div>
                </td>
                <td className="px-3 py-2 font-medium text-gray-800 dark:text-gray-100">{r.name ?? <span className="text-gray-400">—</span>}</td>
                <td className="px-3 py-2 min-w-48 max-w-sm whitespace-pre-wrap text-gray-700 dark:text-gray-300">{r.notes ?? <span className="text-gray-400">—</span>}</td>
                <td className="px-3 py-2 whitespace-nowrap" title={r.finished_at ? `${when(r.started_at)} to ${when(r.finished_at)}` : 'No end time recorded'}>{runMinutes(r)}</td>
                <td className="px-3 py-2 whitespace-nowrap">{usdText(r.cost_usd)}</td>
                <td className="px-3 py-2 whitespace-nowrap"><Pill tone={RUN_STATUS_TONE[r.status] ?? 'neutral'}>{r.status_label}</Pill></td>
                <td className="px-3 py-2 whitespace-nowrap" title={r.judged ? `Judged by the orchestrator, n = ${r.judged}` : 'Not judged'}>{pctText(r.actionable_pct)}{r.judged ? <span className={sub}> (n = {r.judged})</span> : null}</td>
                <td className="px-3 py-2 whitespace-nowrap" title={r.judged ? `Judged by the orchestrator, n = ${r.judged}` : 'Not judged'}>{pctText(r.grounded_pct)}{r.judged ? <span className={sub}> (n = {r.judged})</span> : null}</td>
                <td className="px-3 py-2 whitespace-nowrap" title="Share of the agents' own independent checks that passed">{pctText(r.agent_checks_pct)}{r.agent_checks_n ? <span className={sub}> (n = {r.agent_checks_n})</span> : null}</td>
                {showLlms && (
                <td className="px-3 py-2 whitespace-nowrap">
                  {r.llms.length === 0 ? <span className="text-gray-400" title="Runs made before the models were recorded">—</span> : r.llms.map((l) => (
                    <div key={l.agent} className="text-xs">
                      <span className="font-medium text-gray-800 dark:text-gray-100">{l.kind === 'judge' ? 'orchestrator (judge)' : l.agent}</span>
                      <span className="text-gray-500 dark:text-gray-400"> · {l.kind === 'judge' ? `judge: ${l.validation ?? '—'}` : `run: ${l.execution ?? '—'} · validation: ${l.validation ?? 'none'}`}</span>
                    </div>
                  ))}
                </td>
                )}
                <td className="px-3 py-2 whitespace-nowrap">
                  <button className="btn-sm mr-2 border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" title="Name this run and add notes" onClick={() => setRenaming(r)}>Rename</button>
                  <button className="btn-sm border-gray-200 dark:border-gray-700/60 text-red-600 hover:text-red-700 disabled:opacity-60" disabled={busy === r.run_id || r.status === 'running'}
                    title={r.status === 'running' ? 'A run that is still running cannot be deleted' : 'Delete this run'} onClick={() => remove(r)}>Delete</button>
                </td>
              </tr>
            ))}
            {rows && rows.length === 0 && <tr><td className="px-3 py-6 text-center text-gray-500" colSpan={showLlms ? 11 : 10}>No runs yet. Run the agents (python -m orchestrator) and they will be listed here.</td></tr>}
          </tbody>
        </table>
      </div>
      <p className={`${sub} mt-2`}>Newest first, in your local time. Actionable and Grounded are the orchestrator judge's verdicts on the run's insights; Agent passing checks is the share of the agents' own independent checks that passed (blank when none ran). Cost adds the agents, their own validation and the run-level judge; it is blank for runs that were not priced. Select a date to open the run in Run Analysis.</p>
      {renaming && <RunNotesForm run={renaming} onClose={() => setRenaming(null)} onSaved={() => { setRenaming(null); load(); }} />}
    </>
  );
}

// KAN-46: a popup under its child, shown on hover or focus; placed from its measured size and kept inside the window.
function HoverNote({ title, notes, children }) {
  const anchor = useRef(null);
  const pop = useRef(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  useEffect(() => {
    if (!open) { setPos(null); return undefined; }
    const place = () => {
      if (!anchor.current || !pop.current) return;
      const a = anchor.current.getBoundingClientRect(), h = pop.current.offsetHeight, w = pop.current.offsetWidth;
      const top = a.bottom + 6 + h <= window.innerHeight - 8 ? a.bottom + 6 : Math.max(8, a.top - 6 - h);
      setPos({ top, left: Math.max(8, Math.min(a.left, window.innerWidth - w - 8)) });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  }, [open]);
  if (!notes) return children;
  return (
    <span ref={anchor} onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}>
      {children}
      {open && createPortal(
        <div ref={pop} role="tooltip" style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, zIndex: 2147483000, visibility: pos ? 'visible' : 'hidden', width: 384, maxWidth: 'calc(100vw - 16px)', maxHeight: 'calc(100vh - 16px)', overflowY: 'auto' }}
          className="pointer-events-none rounded-xl border border-gray-200 dark:border-gray-700/60 bg-white dark:bg-gray-800 shadow-lg p-3 text-sm">
          {title && <div className="font-semibold text-gray-800 dark:text-gray-100">{title}</div>}
          <div className="whitespace-pre-wrap text-gray-600 dark:text-gray-300"><L text={notes} /></div>
        </div>, document.body)}
    </span>
  );
}

function RunAnalysis({ initialRunId = 'latest' }) {
  const [runId, setRunId] = useState(initialRunId);
  const [d, setD] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [editing, setEditing] = useState(false);
  const [overviewOpen, setOverviewOpen] = useState(true); // Requisition Actions Overview; choosing an agent tab collapses it
  const [agentTab, setAgentTab] = useState(null); // the agent whose tab is open (the first one until chosen)
  const [expanded, setExpanded] = useState(false); // KAN-46: the run section is collapsed by default
  const [actionError, setActionError] = useState('');
  const latest = useRef(0);

  const load = useCallback(() => {
    const ticket = ++latest.current;
    return api(`/api/dashboard/runs/${encodeURIComponent(runId)}`)
      .then((r) => { if (ticket === latest.current) { setD(r); setError(''); } })
      .catch((e) => { if (ticket === latest.current) { setD(null); setError(e.message); } });
  }, [runId]);
  useEffect(() => { setD((x) => (x && x.run.run_id === runId ? x : null)); load(); }, [runId, load]);

  const remove = async () => {
    const label = d.run.name ? `“${d.run.name}” (${d.run.run_id})` : d.run.run_id;
    if (!window.confirm(`Delete run ${label}? This permanently deletes the run with its ${plural(d.totals.insights, 'insight')}, the run-level judgment and your notes. This cannot be undone.`)) return;
    try {
      await api(`/api/dashboard/runs/${encodeURIComponent(d.run.run_id)}`, { method: 'DELETE' });
      setActionError('');
      setRunId('latest');
      if (runId === 'latest') load();
    } catch (e) { setActionError(e.details ? Object.values(e.details).join('; ') : e.message); }
  };
  const runLabel = (r) => `${r.name ? `${r.name} · ` : ''}${when(r.started_at)} · ${r.status} · ${plural(r.insights, 'insight')}`;

  if (error) return <div className={`${card} p-4 text-sm`}>{/Not found|404/i.test(error) ? 'No runs yet. Run the agents (python -m orchestrator) and the analysis will appear here.' : error}</div>;
  if (!d) return <p className="text-sm text-gray-500">Loading run…</p>;
  const { run, judgment: jg, totals: t } = d;
  const rates = t.rates;
  const runTone = run.status === 'completed' ? 'ok' : run.status === 'partial' ? 'warn' : 'bad';
  const runLabelText = run.status === 'completed' ? 'Complete' : run.status === 'partial' ? 'Partial' : run.status;
  const jgTone = jg.status === 'complete' ? 'ok' : jg.status === 'none' || jg.status === 'skipped' ? 'neutral' : 'bad';
  const jgLabelText = jg.status === 'complete' ? 'Complete' : jg.status === 'none' ? 'Not run' : jg.status;
  const needs = (i) => !i.judgment || !i.judgment.actionable || !i.judgment.grounded || i.judgment.unsupported_claims.length > 0 || i.agent_check?.supported === false;
  const kpi = (label, value, note) => <Stat label={label} value={value} note={note} />;

  return (
    <>
      <div className={`${card} p-3 mb-3`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <HoverNote title={run.name} notes={expanded ? '' : run.notes}>
              <label className="text-sm text-gray-600 dark:text-gray-300">Run{' '}
                <select className="form-select ml-2" value={run.run_id} onChange={(e) => setRunId(e.target.value)}>
                  {d.runs.map((r) => <option key={r.run_id} value={r.run_id}>{runLabel(r)}</option>)}
                </select>
              </label>
            </HoverNote>
            <button className="btn-sm border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={() => setEditing(true)}>Rename / notes</button>
            <button className="btn-sm border-gray-200 dark:border-gray-700/60 text-red-600 hover:text-red-700" onClick={remove}>Delete run</button>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 ml-auto">
            {!expanded && (
              <>
                <Pill tone={TRUST_TONE[jg.trust.level]}>Trust: {jg.trust.level}</Pill>
                <Pill tone={runTone}>Run: {runLabelText}</Pill>
                <Pill tone={jgTone}>Judgment: {jgLabelText}</Pill>
              </>
            )}
          <button type="button" className="btn-sm border-gray-200 dark:border-gray-700/60 text-violet-600" aria-expanded={expanded} onClick={() => setExpanded((x) => !x)}>
            {expanded ? 'Hide details ▴' : 'Show details ▾'}
          </button>
          </div>
        </div>
        {actionError && <div className="text-xs mt-1 text-red-500" role="alert">{actionError}</div>}
        {expanded && (
          <>
            {(run.name || run.notes) && (
              <div className="mt-2 text-sm text-gray-800 dark:text-gray-100">
                {run.name && <div className="font-semibold">{run.name}</div>}
                {run.notes && <div className="whitespace-pre-wrap text-gray-600 dark:text-gray-300">{run.notes}</div>}
              </div>
            )}
            <div className={`${sub} mt-2`}>
              Started {when(run.started_at)} · finished {when(run.finished_at)} · {plural(t.requisitions, 'requisition')} · {plural(t.agents, 'agent')}
              {' '}· judged by {jg.model ?? 'no model'}{jg.prompt_version ? ` (prompt “${jg.prompt_version.name}”)` : ''} · run cost {usdText(t.cost_usd)}
            </div>
            <div className="mt-3"><TrustBadge trust={jg.trust} rect /></div>
            <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
              <span>Run:</span><Pill tone={runTone}>{runLabelText}</Pill>
              <span>Judgment:</span><Pill tone={jgTone}>{jgLabelText}</Pill>
            </div>
          </>
        )}
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-3">
        {kpi('Insights', t.insights, `${plural(t.agents, 'agent')}, ${plural(t.requisitions, 'requisition')}`)}
        {kpi('Actionable', pctText(rates?.actionable_pct), rates ? `n = ${rates.judged} judged` : 'Not judged')}
        {kpi('Backed by data', pctText(rates?.grounded_pct), rates ? `n = ${rates.judged} judged` : 'Not judged')}
        {kpi('No unsupported claims', pctText(rates?.claims_free_pct), rates ? `${plural(rates.unsupported_claims, 'claim')} flagged` : 'Not judged')}
        {kpi('Agents’ own checks passed', pctText(t.own_check_supported_pct), t.own_check_n ? `n = ${t.own_check_n} checked` : 'No checks ran')}
      </div>

      {(jg.top_actions.length > 0 || d.cross_agent_issues.length > 0 || jg.trust.reason) && (
        <details open={overviewOpen} onToggle={(e) => setOverviewOpen(e.currentTarget.open)} className={`${card} p-3 mb-3`}>
          <summary className="cursor-pointer font-medium text-gray-800 dark:text-gray-100">Requisition Actions Overview</summary>
          <div className="mt-3 grid lg:grid-cols-2 gap-3">
          <div className={`${card} p-4`}>
            <div className={h2}>Top actions across all requisitions</div>
            {jg.top_actions.length ? <ol className="list-decimal pl-5 space-y-1 text-sm text-gray-800 dark:text-gray-100">{jg.top_actions.map((a, k) => <li key={k}><L text={a} /></li>)}</ol> : <p className="text-sm text-gray-600 dark:text-gray-300">None reported.</p>}
            <p className={`${sub} mt-3`}>Why this trust level: <L text={jg.trust.reason} /></p>
          </div>
          <div className={`${card} p-4`}>
            <div className={h2}>Where the agents disagree or overlap</div>
            {d.cross_agent_issues.length ? <ul className="list-disc pl-5 space-y-1 text-sm text-gray-800 dark:text-gray-100">{d.cross_agent_issues.map((a, k) => <li key={k}><L text={a} /></li>)}</ul> : <p className="text-sm text-gray-600 dark:text-gray-300">No contradictions or duplicated advice found.</p>}
          </div>
          </div>
        </details>
      )}

      {(() => {
        const cur = d.agents.find((a) => a.agent === agentTab) ?? d.agents[0];
        const mine = cur ? d.insights.filter((i) => i.agent === cur.agent) : [];
        const mineShown = mine.filter((i) => filter === 'all' || needs(i));
        const stat = (label, value) => <div><div className={sub}>{label}</div><div className="text-lg font-semibold text-gray-800 dark:text-gray-100">{value}</div></div>;
        return (
          <div className="mb-3">
            <div className={`${h2} mb-2`}>By agent</div>
            {d.agents.length === 0 ? <div className={`${card} p-4 text-sm`}>This run produced no insights.</div> : (
              <>
                <div className="flex flex-wrap gap-1 border-b border-gray-200 dark:border-gray-700/60" role="tablist" aria-label="Agents">
                  {d.agents.map((a) => {
                    const flagged = d.insights.filter((i) => i.agent === a.agent && needs(i)).length;
                    return (
                      <button key={a.agent} role="tab" aria-selected={a.agent === cur.agent} onClick={() => { setAgentTab(a.agent); setOverviewOpen(false); }}
                        className={`px-3 py-2 text-sm font-medium -mb-px border-b-2 whitespace-nowrap ${a.agent === cur.agent ? 'border-violet-500 text-violet-600 dark:text-violet-400' : 'border-transparent text-gray-600 dark:text-gray-300 hover:text-gray-800 dark:hover:text-gray-100'}`}>
                        {agentName(a.agent)}{flagged > 0 && <span className="ml-1.5 text-xs text-amber-700 dark:text-amber-400" title={`${plural(flagged, 'insight')} need attention`}>⚠ {flagged}</span>}
                      </button>
                    );
                  })}
                </div>
                <div className={`${card} p-4 mt-3`} role="tabpanel">
                  {cur.summary && <p className="text-sm text-gray-800 dark:text-gray-100"><L text={cur.summary} /></p>}
                  {cur.concerns.map((c, k) => <div key={k} className="mt-1 text-sm text-amber-700 dark:text-amber-400">⚠ <L text={c} /></div>)}
                  <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                    {stat('Insights', cur.insights)}
                    {stat('Actionable', pctText(cur.rates?.actionable_pct))}
                    {stat('Backed by data', pctText(cur.rates?.grounded_pct))}
                    {stat('No unsupported claims', pctText(cur.rates?.claims_free_pct))}
                    {stat('Own check passed', <>{pctText(cur.own_check_supported_pct)}{cur.own_check_n ? <span className={sub}> (n = {cur.own_check_n})</span> : null}</>)}
                    {stat('Cost', usdText(cur.cost_usd))}
                  </div>
                  <p className={`${sub} mt-3`}>Percentages are shares of this agent’s insights in this run, with sample sizes shown. Small runs move a lot with each insight.</p>
                </div>
                <div className="my-3 flex flex-wrap items-center justify-between gap-2">
                  <div className={h2 + ' mb-0'}>{agentName(cur.agent)} insights</div>
                  <div className="flex gap-2 text-sm" role="group" aria-label="Insight filter">
                    {[['all', `All (${mine.length})`], ['attention', `Needs attention (${mine.filter(needs).length})`]].map(([k, label]) => (
                      <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)} className={`btn-sm border-gray-200 dark:border-gray-700/60 ${filter === k ? 'bg-gray-900 text-gray-100 dark:bg-gray-100 dark:text-gray-800' : ''}`}>{label}</button>
                    ))}
                  </div>
                </div>
                {mineShown.length === 0 && <div className={`${card} p-4 text-sm mb-3`}>{mine.length ? 'Every insight passed all checks.' : 'This agent produced no insights in this run.'}</div>}
                {mineShown.map((i) => <InsightRow key={i.id} i={i} />)}
              </>
            )}
          </div>
        );
      })()}

      <div className={`${card} p-4 mt-4`}>
        <div className={h2}>Trend over the last {plural(d.trend.length, 'judged run')}</div>
        {d.trend.length < 2 ? <p className="text-sm text-gray-600 dark:text-gray-300">A trend appears once at least two runs have been judged.</p> : (
          <div className="grid sm:grid-cols-3 gap-3 text-sm">
            {[['Actionable', 'actionable_pct'], ['Backed by data', 'grounded_pct'], ['No unsupported claims', 'claims_free_pct']].map(([label, key]) => (
              <div key={key}><div className={sub}>{label}</div><Spark values={d.trend.map((x) => x[key])} label={label} /><div className={sub}>latest {pctText(d.trend[d.trend.length - 1][key])}</div></div>
            ))}
          </div>
        )}
      </div>

      <div className={`${card} p-4 mt-4`}>
        <div className={h2}>What this run cannot tell you</div>
        {d.gaps.length ? <ul className="list-disc pl-5 space-y-1 text-sm text-gray-800 dark:text-gray-100">{d.gaps.map((g, k) => <li key={k}><L text={g} /></li>)}</ul> : <p className="text-sm text-gray-600 dark:text-gray-300">No gaps to report for this run.</p>}
      </div>
      {editing && <RunNotesForm run={d.run} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); load(); }} />}
    </>
  );
}

const VIEWS = [['run', 'Run Analysis'], ['summary', 'Run Summary']];

function RunAnalysisPage() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [view, setView] = useState('run'); // 'run' | 'summary'
  const [openRun, setOpenRun] = useState('latest');

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      <div className="relative flex flex-col flex-1 overflow-y-auto overflow-x-hidden">
        <Header sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
        <main className="grow">
          <div className="px-4 sm:px-6 lg:px-8 py-4 w-full max-w-9xl mx-auto">
            <div className="flex flex-wrap items-end gap-x-6 border-b border-gray-200 dark:border-gray-700/60 mb-3">
              <h1 className="text-xl md:text-2xl text-gray-800 dark:text-gray-100 font-bold pb-1.5">Run Analysis</h1>
              <div role="tablist" aria-label="Run view" className="flex gap-1">
                {VIEWS.map(([k, label]) => (
                  <button key={k} role="tab" aria-selected={view === k} onClick={() => { setView(k); if (k === 'run') setOpenRun('latest'); }}
                    className={`px-4 py-2 text-sm font-medium whitespace-nowrap border-b-2 -mb-px ${view === k ? 'border-violet-500 text-gray-800 dark:text-gray-100' : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700'}`}>{label}</button>
                ))}
              </div>
            </div>
            {view === 'run' && <RunAnalysis key={openRun} initialRunId={openRun} />}
            {view === 'summary' && <RunSummary onOpen={(id) => { setOpenRun(id); setView('run'); }} />}
          </div>
        </main>
      </div>
    </div>
  );
}

export default RunAnalysisPage;
