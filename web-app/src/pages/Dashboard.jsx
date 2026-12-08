import React, { useCallback, useEffect, useRef, useState } from 'react';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import useCloseOnEscape from '../utils/useCloseOnEscape';

// KAN-31: one data model from /api/dashboard, shown as several views for hiring managers and recruiters.
// "What happened" (run) and "how much to trust it" (validation) are kept apart, with a trust badge on every screen.

const TABS = [['overview', 'Overview'], ['pipeline', 'Pipeline'], ['issues', 'Issues & actions'], ['rejections', 'Rejections'], ['validation', 'Validation']];

const TONE = {
  ok: 'bg-green-500/15 text-green-700 dark:text-green-400',
  warn: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  bad: 'bg-red-500/15 text-red-700 dark:text-red-400',
  neutral: 'bg-gray-500/15 text-gray-600 dark:text-gray-300',
};
const STATUS_TONE = { 'On track': 'ok', 'At risk': 'warn', 'Past target': 'bad', Complete: 'ok' };
const TRUST_TONE = { High: 'ok', Medium: 'warn', 'Review needed': 'bad', 'Not checked': 'neutral', 'Not judged': 'neutral' };
const STATUS_ICON = { 'On track': '✓', 'At risk': '⚠', 'Past target': '✕', Complete: '✓' };

const card = 'bg-white dark:bg-gray-800 shadow-xs rounded-xl border border-gray-200 dark:border-gray-700/60';
const h2 = 'text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-2';
const sub = 'text-xs text-gray-500 dark:text-gray-400';

const Pill = ({ tone = 'neutral', className = '', children }) => <span className={`inline-flex items-center justify-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ${TONE[tone]} ${className}`}>{children}</span>;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const when = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'never');
const days = (d) => (d === null || d === undefined ? '—' : `${Number.isInteger(d) ? d : d.toFixed(1)} ${d === 1 ? 'day' : 'days'}`);
const changeText = (c) => (c === null || c === undefined ? 'No earlier run' : c === 0 ? 'No change' : `${c > 0 ? '+' : '−'}${Math.abs(c)} ${Math.abs(c) === 1 ? 'day' : 'days'} vs last run`);

async function api(path, options) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error || `Request failed (${res.status})`), { details: data?.details });
  return data;
}

function TrustBadge({ trust, onClick }) {
  const label = `Trust: ${trust.level}`;
  const body = <><span className="font-semibold">{label}</span><span className="hidden sm:inline"> · {trust.reason}</span></>;
  const cls = `rounded-full px-3 py-1.5 text-sm text-left ${TONE[TRUST_TONE[trust.level]]}`;
  return onClick
    ? <button type="button" className={`${cls} hover:opacity-80`} onClick={onClick} aria-label={`${label}. ${trust.reason} Open validation details`}>{body}</button>
    : <span className={cls}>{body}</span>;
}

function RunHeader({ data, onValidation }) {
  const { requisition: r, header: h, trust } = data;
  const run = h.run;
  return (
    <div className={`${card} p-3 mb-3`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-lg font-semibold text-gray-800 dark:text-gray-100">{r.title} · {r.req_id}</div>
          <div className={sub}>
            {r.level} · open {plural(r.days_open, 'day')} (target {r.target_close_days}) · data as of {when(h.data_as_of)} · last run {when(h.last_run_at)}
          </div>
        </div>
        <TrustBadge trust={trust} onClick={onValidation} />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
        <span>Run:</span>
        <Pill tone={run.status === 'complete' ? 'ok' : run.status === 'partial' ? 'warn' : run.status === 'none' ? 'neutral' : 'bad'}>
          {run.status === 'none' ? 'No run yet' : run.status === 'complete' ? 'Complete' : run.status === 'partial' ? 'Partial' : 'Failed'}
        </Pill>
        <span>Checks that ran: {run.checks_ran.length ? run.checks_ran.join(', ') : 'none'}</span>
      </div>
      {run.missing.length > 0 && (
        <div className="mt-2 rounded-lg px-3 py-2 text-sm bg-amber-500/10 text-amber-700 dark:text-amber-400">
          Some sections of the last run are missing: {run.missing.map((m) => m.section).join(', ')}. The numbers below that come from them may be out of date.
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, note, tone }) {
  return (
    <div className={`${card} p-3`}>
      <div className={h2}>{label}</div>
      <div className={`text-2xl font-bold ${tone === 'bad' ? 'text-red-600' : 'text-gray-800 dark:text-gray-100'}`}>{value}</div>
      <div className={sub}>{note}</div>
    </div>
  );
}

function Overview({ data, go }) {
  const { totals: t, findings, agent_insights: ai } = data;
  const top = findings[0];
  const pastNames = data.pipeline.filter((s) => s.status === 'Past target').map((s) => s.stage);
  return (
    <>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
        <Stat label="Active candidates" value={t.active} note={`${t.candidates} submitted, ${t.rejected} rejected`} />
        <Stat label="Stages past target" value={t.stages_past_target} tone={t.stages_past_target ? 'bad' : undefined} note={pastNames.length ? pastNames.slice(0, 2).join(', ') + (pastNames.length > 2 ? '…' : '') : 'All on track'} />
        <Stat label="Open actions" value={t.open_actions} note={t.open_actions ? 'Follow up in Issues & actions' : 'Nothing waiting'} />
        <Stat label={`Rejections, last ${data.rejections.window_days} days`} value={data.rejections.total} note="See Rejections for reasons" />
      </div>
      <div className={`${card} p-4 mb-3`}>
        <div className={h2}>Top issue this week</div>
        {top ? (
          <>
            <p className="text-gray-800 dark:text-gray-100"><strong>{top.title}.</strong> {top.body}</p>
            <p className="mt-2 text-sm"><strong>Suggested action:</strong> {top.action}</p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white" onClick={() => go('issues')}>Review issue</button>
              <span className={sub}>Owner: {top.owner} · Confidence: {top.confidence} · Trust: {data.trust.level}</span>
            </div>
          </>
        ) : <p className="text-sm text-gray-600 dark:text-gray-300">Nothing is past target right now.</p>}
      </div>
      {ai.map((i) => (
        <div key={i.agent} className={`${card} p-4 mb-3`}>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <div className={h2 + ' mb-0'}>Recommendation · {i.agent} agent</div>
            <span className="flex items-center gap-2"><Pill tone="neutral">Confidence: {i.confidence}</Pill><Pill tone={TRUST_TONE[i.trust.level]}>Trust: {i.trust.level}</Pill></span>
          </div>
          <p className="text-sm text-gray-800 dark:text-gray-100 whitespace-pre-wrap">{i.recommendation}</p>
          <details className="mt-3 text-sm">
            <summary className="cursor-pointer text-violet-600">View evidence and alternative</summary>
            <div className="mt-2 space-y-2 text-gray-700 dark:text-gray-300">
              <div className={sub}>{i.trust.reason}{i.candidates_analyzed ? ` Based on ${i.candidates_analyzed} candidates` : ''}{i.history ? ` and ${plural(i.history.requisitions, 'similar past requisition')}.` : '.'}</div>
              <ul className="list-disc pl-5">
                {i.evidence.map((e, k) => <li key={k}>{e.type === 'stat' ? `${e.ref}: ${e.value}` : e.type === 'candidates' ? `${e.ref}: ${(e.candidate_ids ?? []).length} candidates` : `${e.ref}: ${e.text ?? ''}`}</li>)}
              </ul>
              {i.alternative && <p><strong>Cheaper alternative:</strong> {i.alternative.description} <em>{i.alternative.tradeoff}</em></p>}
            </div>
          </details>
        </div>
      ))}
    </>
  );
}

function Pipeline({ data, go }) {
  const [sel, setSel] = useState(null);
  const rows = data.pipeline;
  const max = Math.max(1, ...rows.map((r) => r.candidates));
  const s = sel === null ? null : rows[sel];
  const related = s ? data.findings.filter((f) => f.stage === s.stage) : [];
  return (
    <>
      <div className={`${card} overflow-x-auto`}>
        <div className="p-3 pb-0"><div className={h2}>Pipeline health · select a stage for detail</div></div>
        <table className="table-auto w-full text-sm">
          <thead className="text-xs uppercase text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-700/60">
            <tr>{['Stage', 'Candidates', 'Median in stage', 'Target', 'Status', 'Change'].map((c) => <th key={c} className="px-3 py-1.5 text-left font-semibold whitespace-nowrap">{c}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.stage} tabIndex={0} onClick={() => setSel(i)} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setSel(i))}
                aria-label={`${r.stage}, select for detail`} className={`cursor-pointer border-b border-gray-100 dark:border-gray-700/60 hover:bg-gray-50 dark:hover:bg-gray-700/30 ${sel === i ? 'bg-violet-500/10' : ''}`}>
                <td className="px-3 py-2 font-medium text-gray-800 dark:text-gray-100">{r.stage}</td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2"><span className="w-5 text-right">{r.candidates}</span>
                    <span className="h-2 w-24 rounded bg-gray-200 dark:bg-gray-700 overflow-hidden" aria-hidden="true"><i className="block h-full bg-violet-500" style={{ width: `${(r.candidates / max) * 100}%` }} /></span></div>
                </td>
                <td className="px-3 py-2">{r.terminal ? '—' : days(r.median_days)}</td>
                <td className="px-3 py-2">{r.terminal ? '—' : days(r.target_days)}</td>
                <td className="px-3 py-2">{STATUS_TONE[r.status] ? <Pill tone={STATUS_TONE[r.status]}>{STATUS_ICON[r.status]} {r.status}</Pill> : <span className={sub}>{r.status}</span>}</td>
                <td className="px-3 py-2 whitespace-nowrap text-gray-600 dark:text-gray-300">{r.terminal || !r.candidates ? '—' : changeText(r.change_days)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className={`${sub} p-3`}>Totals: {data.totals.active} active, {data.totals.rejected} rejected, {data.totals.hired} accepted. Days are rounded to one decimal.</p>
      </div>
      <div className={`${card} p-4 mt-4`} aria-live="polite">
        {s ? (
          <>
            <div className={h2}>{s.stage}</div>
            <p className="text-sm text-gray-800 dark:text-gray-100">
              {s.terminal ? `${plural(s.candidates, 'candidate')} accepted.` : `${plural(s.candidates, 'candidate')} here, median ${days(s.median_days)} against a ${days(s.target_days)} target; ${s.past_target} past target${s.past_target ? `, by ${days(s.avg_days_over)} on average` : ''}.`}
            </p>
            {related.length > 0 && <button className="btn-sm mt-3 border-gray-200 dark:border-gray-700/60 text-violet-600" onClick={() => go('issues')}>See {plural(related.length, 'related issue')}</button>}
          </>
        ) : <p className={sub}>Select a stage to see how many candidates are past target and the related issues.</p>}
      </div>
    </>
  );
}

function ActionControl({ f, data, reqId, reload }) {
  const [owner, setOwner] = useState(f.owner);
  const [due, setDue] = useState('');
  const [err, setErr] = useState('');
  const t = f.tracked;
  const run = (fn) => fn().then(reload).catch((e) => setErr(Object.values(e.details ?? {})[0] || e.message));
  if (t) {
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <Pill tone={t.status === 'Done' ? 'ok' : t.status === 'In progress' ? 'warn' : 'neutral'}>{t.status}</Pill>
        <span>Owner: <strong>{t.owner}</strong>{t.due_date ? ` · due ${t.due_date}` : ''}</span>
        <select className="form-select text-sm py-1" aria-label={`Status of ${f.title}`} value={t.status}
          onChange={(e) => run(() => api(`/api/dashboard/actions/${t.id}`, { method: 'PATCH', body: JSON.stringify({ status: e.target.value }) }))}>
          {data.action_statuses.map((s) => <option key={s}>{s}</option>)}
        </select>
        {err && <span className="text-red-600">{err}</span>}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <label className={sub}>Owner <select className="form-select text-sm py-1 ml-1" value={owner} onChange={(e) => setOwner(e.target.value)}>{data.owners.map((o) => <option key={o}>{o}</option>)}</select></label>
      <label className={sub}>Due <input type="date" className="form-input text-sm py-1 ml-1" value={due} onChange={(e) => setDue(e.target.value)} /></label>
      <button className="btn-sm bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800" onClick={() => run(() => api('/api/dashboard/actions', { method: 'POST', body: JSON.stringify({ req_id: reqId, finding_key: f.key, title: f.title, owner, due_date: due || null }) }))}>Assign action</button>
      {err && <span className="text-red-600">{err}</span>}
    </div>
  );
}

function Issues({ data, reload }) {
  const reqId = data.requisition.req_id;
  return (
    <>
      {data.findings.length === 0 && <div className={`${card} p-4 text-sm`}>No issues found. Nothing is past target and no agent has reported a bottleneck.</div>}
      {data.findings.map((f, i) => (
        <div key={f.key} className={`${card} p-4 mb-3 border-l-4 ${f.severity === 'high' ? 'border-l-red-500' : 'border-l-amber-500'}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-gray-800 dark:text-gray-100">{i + 1}. {f.title}</h3>
            <span className="flex items-center gap-2"><Pill tone={f.severity === 'high' ? 'bad' : 'warn'}>{f.severity === 'high' ? 'High impact' : 'Medium impact'}</Pill><Pill>Confidence: {f.confidence}</Pill></span>
          </div>
          <p className="mt-1 text-sm text-gray-700 dark:text-gray-300">{f.body}</p>
          <p className={`${sub} mt-1`}>Impact: {f.impact_text}</p>
          <p className="mt-2 text-sm"><strong>Suggested action:</strong> {f.action}</p>
          <p className="text-sm"><strong>Suggested owner:</strong> {f.owner}</p>
          <div className="mt-3"><ActionControl f={f} data={data} reqId={reqId} reload={reload} /></div>
          <details className="mt-3 text-sm"><summary className="cursor-pointer text-violet-600">View evidence</summary><p className="mt-2 text-gray-700 dark:text-gray-300">{f.evidence}{f.data_points ? ` Data points: ${f.data_points}.` : ''}</p></details>
        </div>
      ))}
      <p className={sub}>Ranked by impact: candidates affected × days over target. Findings with no measured impact follow. Assigned actions stay here until they are marked Done.</p>
    </>
  );
}

function Rejections({ data, windowDays, setWindowDays }) {
  const r = data.rejections;
  const max = Math.max(1, ...r.reasons.map((x) => x.count));
  return (
    <>
      <div className="flex items-center gap-2 mb-3 text-sm" role="group" aria-label="Rejection window">
        <span className={sub}>Window:</span>
        {[30, 90].map((w) => <button key={w} aria-pressed={windowDays === w} onClick={() => setWindowDays(w)}
          className={`btn-sm border-gray-200 dark:border-gray-700/60 ${windowDays === w ? 'bg-gray-900 text-gray-100 dark:bg-gray-100 dark:text-gray-800' : ''}`}>Last {w} days</button>)}
      </div>
      <div className="grid lg:grid-cols-3 gap-3">
        <div className={`${card} p-4 lg:col-span-2`}>
          <div className={h2}>Reasons for rejection (n = {r.total})</div>
          {r.total === 0 && <p className="text-sm text-gray-600 dark:text-gray-300">No rejections in this window.</p>}
          {r.reasons.map((x) => (
            <div key={x.label} className="grid grid-cols-[11rem_1fr_6rem] items-center gap-3 my-2 text-sm">
              <span className="text-gray-800 dark:text-gray-100">{x.label}{x.small ? <span className={`${sub} ml-1`} title="Fewer than 5 candidates">(small sample)</span> : null}</span>
              <span role="img" aria-label={`${x.label}: ${x.count} of ${r.total}`} className="h-2.5 rounded bg-gray-200 dark:bg-gray-700 overflow-hidden"><i className={`block h-full ${x.unclassified ? 'bg-amber-500' : 'bg-violet-500'}`} style={{ width: `${(x.count / max) * 100}%` }} /></span>
              <span className="text-right">{x.count} ({x.percent}%)</span>
            </div>
          ))}
          {r.unclassified.flagged && <p className="mt-3 rounded-lg px-3 py-2 text-sm bg-amber-500/10 text-amber-700 dark:text-amber-400">⚠ {r.unclassified.percent}% of rejections could not be categorized (target {r.unclassified.target_percent}% or less). A growing unknown means the categories no longer capture what is happening.</p>}
        </div>
        <div className={`${card} p-4`}>
          <div className={h2}>Notice timeliness</div>
          {r.notice_timeliness ? null : <p className="text-sm text-gray-600 dark:text-gray-300">Not available yet. The date a rejection notice is sent to the candidate is not recorded.</p>}
        </div>
      </div>
      <div className={`${card} p-4 mt-4`}>
        <div className={h2}>Cross-findings</div>
        {data.cross_findings.length === 0 && <p className="text-sm text-gray-600 dark:text-gray-300">Not enough data yet.</p>}
        <ul className="space-y-2 text-sm text-gray-800 dark:text-gray-100">
          {data.cross_findings.map((c) => <li key={c.stage} className={c.enough ? '' : 'text-gray-500 dark:text-gray-400'}>{c.text}</li>)}
        </ul>
        <p className={`${sub} mt-3`}>Based on past requisitions for the same role family. Shown only when each side has at least 30 stage visits.</p>
      </div>
    </>
  );
}

function Validation({ data, reqId, reload }) {
  const v = data.validation;
  const [notes, setNotes] = useState({});
  const [err, setErr] = useState('');
  const decide = (item, decision) => api('/api/dashboard/review', { method: 'POST', body: JSON.stringify({ req_id: reqId, item_key: item.key, decision, note: notes[item.key] || undefined }) })
    .then(() => { setErr(''); return reload(); }).catch((e) => setErr(Object.values(e.details ?? {})[0] || e.message));
  const open = v.flagged.filter((q) => !q.decision);
  return (
    <>
      <div className={`${card} p-4 mb-3`}>
        <div className={h2}>Trust for this run</div>
        <TrustBadge trust={v.trust} />
        <p className={`${sub} mt-2`}>High: every claim checked and none flagged. Medium: some points flagged or the run was partial. Review needed: the independent check found claims not backed by the data.</p>
      </div>
      <div className="grid lg:grid-cols-5 gap-3">
        <div className={`${card} p-4 lg:col-span-3`}>
          <div className={h2}>Checks run</div>
          {v.checks.map((c) => (
            <div key={c.name} className="grid grid-cols-[1.5rem_1fr_auto] gap-2 py-3 border-b border-gray-100 dark:border-gray-700/60 last:border-0 text-sm">
              <span className={c.ok ? 'text-green-600' : c.ok === false ? 'text-amber-600' : 'text-gray-400'} aria-hidden="true">{c.ok ? '✓' : c.ok === false ? '⚠' : '·'}</span>
              <div><div className="font-medium text-gray-800 dark:text-gray-100">{c.name}</div><div className={sub}>{c.detail}</div></div>
              <Pill className="self-start" tone={c.ok ? 'ok' : c.ok === false ? 'warn' : 'neutral'}>{c.result}</Pill>
            </div>
          ))}
          <p className={`${sub} mt-3`}>The list of checks matters more than a pass rate: each line says what was looked at.</p>
        </div>
        <div className={`${card} p-4 lg:col-span-2`}>
          <div className={h2}>Review queue {open.length ? `(${open.length} open)` : ''}</div>
          {err && <p className="text-sm text-red-600 mb-2">{err}</p>}
          {v.flagged.length === 0 && <p className="text-sm text-gray-600 dark:text-gray-300">Queue is clear. Nothing needs review.</p>}
          {v.flagged.map((q) => (
            <div key={q.key} className={`rounded-lg border border-gray-200 dark:border-gray-700/60 p-3 mb-3 text-sm ${q.decision ? 'opacity-60' : ''}`}>
              <div className="font-medium text-gray-800 dark:text-gray-100">{q.kind}{q.agent ? ` · ${q.agent}` : ''}</div>
              <p className="mt-1 text-gray-700 dark:text-gray-300">{q.text}</p>
              {q.decision ? <p className={`${sub} mt-2`}>Marked: {q.decision}. Decisions feed back into evaluation.</p> : (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <input className="form-input text-xs py-1 flex-1 min-w-32" placeholder="Note (required to correct)" aria-label="Review note" value={notes[q.key] ?? ''} onChange={(e) => setNotes({ ...notes, [q.key]: e.target.value })} />
                  {['approve', 'correct', 'dismiss'].map((d) => <button key={d} className="btn-xs border-gray-200 dark:border-gray-700/60 capitalize" onClick={() => decide(q, d)}>{d}</button>)}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
      <div className={`${card} p-4 mt-4`}>
        <div className={h2}>What this run cannot tell you</div>
        <ul className="list-disc pl-5 space-y-1 text-sm text-gray-800 dark:text-gray-100">{v.gaps.map((g) => <li key={g}>{g}</li>)}</ul>
      </div>
    </>
  );
}

// ---------- Run Analysis (KAN-35): the orchestrator's view of one whole run, across all requisitions ----------

const pctText = (v) => (v === null || v === undefined ? '—' : `${v}%`);
const usdText = (v) => (v === null || v === undefined ? '—' : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);

function Spark({ values, label }) {
  const pts = values.map((v, i) => (v === null ? null : [values.length === 1 ? 50 : (i / (values.length - 1)) * 100, 28 - (v / 100) * 26 - 1])).filter(Boolean);
  return (
    <svg viewBox="0 0 100 28" className="w-28 h-8" role="img" aria-label={`${label}: ${values.map(pctText).join(', ')}`}>
      <polyline points={pts.map((p) => p.join(',')).join(' ')} fill="none" stroke="currentColor" strokeWidth="1.5" className="text-violet-500" />
      {pts.map((p, i) => <circle key={i} cx={p[0]} cy={p[1]} r="1.8" className="fill-violet-500" />)}
    </svg>
  );
}

function Verdict({ ok, yes, no }) {
  return <Pill tone={ok ? 'ok' : 'bad'}>{ok ? '✓' : '✕'} {ok ? yes : no}</Pill>;
}

function InsightRow({ i }) {
  const j = i.judgment, c = i.agent_check;
  const claims = j?.unsupported_claims ?? [];
  return (
    <div className={`${card} p-3 mb-3`}>
      <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
        <Pill>{i.agent}</Pill>{i.req_id && <Pill>{i.req_id}</Pill>}<span className={sub}>Confidence {i.confidence_level}</span>
      </div>
      <p className="text-sm text-gray-800 dark:text-gray-100">{i.recommendation}</p>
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
          {j && <p><strong>Actionable:</strong> {j.actionable_reason} <strong>Backed by data:</strong> {j.grounded_reason}</p>}
          {claims.length > 0 && <div><strong>Unsupported claims</strong><ul className="list-disc pl-5">{claims.map((x, k) => <li key={k}>{x}</li>)}</ul></div>}
          {c?.issues?.length > 0 && <div><strong>Issues found by the agent’s own check</strong><ul className="list-disc pl-5">{c.issues.map((x, k) => <li key={k}>{x}</li>)}</ul></div>}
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
      <div className={`${card} overflow-x-auto`}>
        <table className="table-auto w-full text-sm">
          <thead className="text-xs uppercase text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-700/60">
            <tr><th className={th}>Run date</th><th className={th}>Run name</th><th className={th}>Run notes</th><th className={th}>LLMs (run / validation)</th><th className={th} title="The orchestrator judge's verdict: does the insight tell you something concrete to do?">Actionable</th><th className={th} title="The orchestrator judge's verdict: is every figure and name in the insight backed by the data it cites?">Grounded</th><th className={th} title="Each agent's own validator: share of its independent checks that found no material problem">Agent passing checks</th><th className={th}>Cost</th><th className={th}>Status</th><th className={th}>Action</th></tr>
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
                <td className="px-3 py-2 whitespace-nowrap">
                  {r.llms.length === 0 ? <span className="text-gray-400" title="Runs made before the models were recorded">—</span> : r.llms.map((l) => (
                    <div key={l.agent} className="text-xs">
                      <span className="font-medium text-gray-800 dark:text-gray-100">{l.kind === 'judge' ? 'orchestrator (judge)' : l.agent}</span>
                      <span className="text-gray-500 dark:text-gray-400"> · {l.kind === 'judge' ? `judge: ${l.validation ?? '—'}` : `run: ${l.execution ?? '—'} · validation: ${l.validation ?? 'none'}`}</span>
                    </div>
                  ))}
                </td>
                <td className="px-3 py-2 whitespace-nowrap" title={r.judged ? `Judged by the orchestrator, n = ${r.judged}` : 'Not judged'}>{pctText(r.actionable_pct)}{r.judged ? <span className={sub}> (n = {r.judged})</span> : null}</td>
                <td className="px-3 py-2 whitespace-nowrap" title={r.judged ? `Judged by the orchestrator, n = ${r.judged}` : 'Not judged'}>{pctText(r.grounded_pct)}{r.judged ? <span className={sub}> (n = {r.judged})</span> : null}</td>
                <td className="px-3 py-2 whitespace-nowrap" title="Share of the agents' own independent checks that passed">{pctText(r.agent_checks_pct)}{r.agent_checks_n ? <span className={sub}> (n = {r.agent_checks_n})</span> : null}</td>
                <td className="px-3 py-2 whitespace-nowrap">{usdText(r.cost_usd)}</td>
                <td className="px-3 py-2 whitespace-nowrap"><Pill tone={RUN_STATUS_TONE[r.status] ?? 'neutral'}>{r.status_label}</Pill></td>
                <td className="px-3 py-2 whitespace-nowrap">
                  <button className="btn-sm mr-2 border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" title="Name this run and add notes" onClick={() => setRenaming(r)}>Rename</button>
                  <button className="btn-sm border-gray-200 dark:border-gray-700/60 text-red-600 hover:text-red-700 disabled:opacity-60" disabled={busy === r.run_id || r.status === 'running'}
                    title={r.status === 'running' ? 'A run that is still running cannot be deleted' : 'Delete this run'} onClick={() => remove(r)}>Delete</button>
                </td>
              </tr>
            ))}
            {rows && rows.length === 0 && <tr><td className="px-3 py-6 text-center text-gray-500" colSpan={10}>No runs yet. Run the agents (python -m orchestrator) and they will be listed here.</td></tr>}
          </tbody>
        </table>
      </div>
      <p className={`${sub} mt-2`}>Newest first, in your local time. Actionable and Grounded are the orchestrator judge's verdicts on the run's insights; Agent passing checks is the share of the agents' own independent checks that passed (blank when none ran). Cost adds the agents, their own validation and the run-level judge; it is blank for runs that were not priced. Select a date to open the run in Run Analysis.</p>
      {renaming && <RunNotesForm run={renaming} onClose={() => setRenaming(null)} onSaved={() => { setRenaming(null); load(); }} />}
    </>
  );
}

function RunAnalysis({ initialRunId = 'latest' }) {
  const [runId, setRunId] = useState(initialRunId);
  const [d, setD] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [editing, setEditing] = useState(false);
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
  const needs = (i) => !i.judgment || !i.judgment.actionable || !i.judgment.grounded || i.judgment.unsupported_claims.length > 0 || i.agent_check?.supported === false;
  const shown = d.insights.filter((i) => filter === 'all' || needs(i));
  const kpi = (label, value, note) => <Stat label={label} value={value} note={note} />;

  return (
    <>
      <div className={`${card} p-3 mb-3`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <label className="text-sm text-gray-600 dark:text-gray-300">Run{' '}
              <select className="form-select ml-2" value={run.run_id} onChange={(e) => setRunId(e.target.value)}>
                {d.runs.map((r) => <option key={r.run_id} value={r.run_id}>{runLabel(r)}</option>)}
              </select>
            </label>
            <button className="btn-sm ml-2 border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={() => setEditing(true)}>Rename / notes</button>
            <button className="btn-sm ml-2 border-gray-200 dark:border-gray-700/60 text-red-600 hover:text-red-700" onClick={remove}>Delete run</button>
            {actionError && <div className="text-xs mt-1 text-red-500" role="alert">{actionError}</div>}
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
          </div>
          <TrustBadge trust={jg.trust} />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
          <span>Run:</span><Pill tone={run.status === 'completed' ? 'ok' : run.status === 'partial' ? 'warn' : 'bad'}>{run.status === 'completed' ? 'Complete' : run.status === 'partial' ? 'Partial' : run.status}</Pill>
          <span>Judgment:</span><Pill tone={jg.status === 'complete' ? 'ok' : jg.status === 'none' || jg.status === 'skipped' ? 'neutral' : 'bad'}>{jg.status === 'complete' ? 'Complete' : jg.status === 'none' ? 'Not run' : jg.status}</Pill>
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-3">
        {kpi('Insights', t.insights, `${plural(t.agents, 'agent')}, ${plural(t.requisitions, 'requisition')}`)}
        {kpi('Actionable', pctText(rates?.actionable_pct), rates ? `n = ${rates.judged} judged` : 'Not judged')}
        {kpi('Backed by data', pctText(rates?.grounded_pct), rates ? `n = ${rates.judged} judged` : 'Not judged')}
        {kpi('No unsupported claims', pctText(rates?.claims_free_pct), rates ? `${plural(rates.unsupported_claims, 'claim')} flagged` : 'Not judged')}
        {kpi('Agents’ own checks passed', pctText(t.own_check_supported_pct), t.own_check_n ? `n = ${t.own_check_n} checked` : 'No checks ran')}
      </div>

      {(jg.top_actions.length > 0 || d.cross_agent_issues.length > 0 || jg.trust.reason) && (
        <div className="grid lg:grid-cols-2 gap-3 mb-3">
          <div className={`${card} p-4`}>
            <div className={h2}>Top actions across all requisitions</div>
            {jg.top_actions.length ? <ol className="list-decimal pl-5 space-y-1 text-sm text-gray-800 dark:text-gray-100">{jg.top_actions.map((a, k) => <li key={k}>{a}</li>)}</ol> : <p className="text-sm text-gray-600 dark:text-gray-300">None reported.</p>}
            <p className={`${sub} mt-3`}>Why this trust level: {jg.trust.reason}</p>
          </div>
          <div className={`${card} p-4`}>
            <div className={h2}>Where the agents disagree or overlap</div>
            {d.cross_agent_issues.length ? <ul className="list-disc pl-5 space-y-1 text-sm text-gray-800 dark:text-gray-100">{d.cross_agent_issues.map((a, k) => <li key={k}>{a}</li>)}</ul> : <p className="text-sm text-gray-600 dark:text-gray-300">No contradictions or duplicated advice found.</p>}
          </div>
        </div>
      )}

      <div className={`${card} overflow-x-auto mb-3`}>
        <div className="p-3 pb-0"><div className={h2}>By agent</div></div>
        <table className="table-auto w-full text-sm">
          <thead className="text-xs uppercase text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-700/60">
            <tr>{['Agent', 'Insights', 'Actionable', 'Backed by data', 'No unsupported claims', 'Own check passed', 'Cost'].map((c, k) => <th key={c} className={`px-3 py-1.5 text-left font-semibold whitespace-nowrap ${k === 0 ? 'w-[60%]' : ''}`}>{c}</th>)}</tr>
          </thead>
          <tbody>
            {d.agents.map((a) => (
              <tr key={a.agent} className="border-b border-gray-100 dark:border-gray-700/60 align-top">
                <td className="px-3 py-2"><div className="font-medium text-gray-800 dark:text-gray-100">{a.agent}</div>{a.summary && <div className={sub}>{a.summary}</div>}{a.concerns.map((c, k) => <div key={k} className="text-xs text-amber-700 dark:text-amber-400">⚠ {c}</div>)}</td>
                <td className="px-3 py-2 whitespace-nowrap">{a.insights}</td>
                <td className="px-3 py-2 whitespace-nowrap">{pctText(a.rates?.actionable_pct)}</td>
                <td className="px-3 py-2 whitespace-nowrap">{pctText(a.rates?.grounded_pct)}</td>
                <td className="px-3 py-2 whitespace-nowrap">{pctText(a.rates?.claims_free_pct)}</td>
                <td className="px-3 py-2 whitespace-nowrap">{pctText(a.own_check_supported_pct)}{a.own_check_n ? <span className={sub}> (n = {a.own_check_n})</span> : null}</td>
                <td className="px-3 py-2 whitespace-nowrap">{usdText(a.cost_usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className={`${sub} p-3`}>Percentages are shares of the insights in this run, with sample sizes shown. Small runs move a lot with each insight.</p>
      </div>

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className={h2 + ' mb-0'}>Every insight</div>
        <div className="flex gap-2 text-sm" role="group" aria-label="Insight filter">
          {[['all', `All (${d.insights.length})`], ['attention', `Needs attention (${d.insights.filter(needs).length})`]].map(([k, label]) => (
            <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)} className={`btn-sm border-gray-200 dark:border-gray-700/60 ${filter === k ? 'bg-gray-900 text-gray-100 dark:bg-gray-100 dark:text-gray-800' : ''}`}>{label}</button>
          ))}
        </div>
      </div>
      {shown.length === 0 && <div className={`${card} p-4 text-sm mb-3`}>{d.insights.length ? 'Every insight passed all checks.' : 'This run produced no insights.'}</div>}
      {shown.map((i) => <InsightRow key={i.id} i={i} />)}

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
        {d.gaps.length ? <ul className="list-disc pl-5 space-y-1 text-sm text-gray-800 dark:text-gray-100">{d.gaps.map((g, k) => <li key={k}>{g}</li>)}</ul> : <p className="text-sm text-gray-600 dark:text-gray-300">No gaps to report for this run.</p>}
      </div>
      {editing && <RunNotesForm run={d.run} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); load(); }} />}
    </>
  );
}

function Dashboard() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [view, setView] = useState('requisition'); // 'requisition' | 'run' | 'summary'
  const [openRun, setOpenRun] = useState('latest');
  const [tab, setTab] = useState('overview');
  const [reqId, setReqId] = useState('');
  const [windowDays, setWindowDays] = useState(30);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  const [reqs, setReqs] = useState([]);
  const latest = useRef(0);

  // Always the data of the selected requisition: a slower, older response must not overwrite a newer one.
  const load = useCallback(() => {
    const ticket = ++latest.current;
    return api(`/api/dashboard?window=${windowDays}${reqId ? `&req_id=${reqId}` : ''}`)
      .then((d) => {
        if (ticket !== latest.current) return;
        setData(d); setReqs(d.requisitions); setError('');
        if (!reqId) setReqId(d.requisition.req_id);
      })
      .catch((e) => { if (ticket === latest.current) { setData(null); setError(e.message); } });
  }, [reqId, windowDays]);
  useEffect(() => { load(); }, [load]);

  const switching = data && reqId && data.requisition.req_id !== reqId; // the selection changed and its data has not arrived yet

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      <div className="relative flex flex-col flex-1 overflow-y-auto overflow-x-hidden">
        <Header sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
        <main className="grow">
          <div className="px-4 sm:px-6 lg:px-8 py-4 w-full max-w-9xl mx-auto">
            {/* One row: the page title, the two views, and (for Requisition Analysis) the requisition picker */}
            <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-1 border-b border-gray-200 dark:border-gray-700/60 mb-3">
              <div className="flex flex-wrap items-end gap-x-6 min-w-0">
                <h1 className="text-xl md:text-2xl text-gray-800 dark:text-gray-100 font-bold pb-1.5">Dashboard</h1>
                <div role="tablist" aria-label="Dashboard view" className="flex gap-1">
                  {[['requisition', 'Requisition Analysis'], ['run', 'Run Analysis'], ['summary', 'Run Summary']].map(([k, label]) => (
                    <button key={k} role="tab" aria-selected={view === k} onClick={() => { setView(k); if (k === 'run') setOpenRun('latest'); }}
                      className={`px-4 py-2 text-sm font-medium whitespace-nowrap border-b-2 -mb-px ${view === k ? 'border-violet-500 text-gray-800 dark:text-gray-100' : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700'}`}>{label}</button>
                  ))}
                </div>
              </div>
              {view === 'requisition' && reqs.length > 0 && (
                <label className="text-sm text-gray-600 dark:text-gray-300 pb-1.5">Requisition{' '}
                  <select className="form-select ml-2 py-1" value={reqId} onChange={(e) => setReqId(e.target.value)}>
                    {reqs.map((r) => <option key={r.req_id} value={r.req_id}>{r.req_id} · {r.title}</option>)}
                  </select>
                </label>
              )}
            </div>

            {view === 'run' && <RunAnalysis key={openRun} initialRunId={openRun} />}
            {view === 'summary' && <RunSummary onOpen={(id) => { setOpenRun(id); setView('run'); }} />}

            {view === 'requisition' && (
              <>
            {error && <div className="mb-3 px-3 py-2 rounded-lg text-sm bg-red-500/10 text-red-600">{error}</div>}
            {!data && !error && <p className="text-sm text-gray-500">Loading…</p>}
            {!data && error && reqs.length === 0 && <p className="text-sm text-gray-500">There are no active requisitions to show yet. Create one under Sourcing → Requisition.</p>}
            {switching && <p className="text-sm text-gray-500">Loading {reqId}…</p>}

            {data && !switching && (
              <React.Fragment key={data.requisition.req_id}>
                <RunHeader data={data} onValidation={() => setTab('validation')} />
                <div role="tablist" className="flex gap-1 overflow-x-auto border-b border-gray-200 dark:border-gray-700/60 mb-3">
                  {TABS.map(([k, label]) => (
                    <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
                      className={`px-3 py-2 text-sm whitespace-nowrap border-b-2 ${tab === k ? 'border-violet-500 font-semibold text-gray-800 dark:text-gray-100' : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700'}`}>
                      {label}{k === 'validation' && data.validation.flagged.some((q) => !q.decision) ? ` (${data.validation.flagged.filter((q) => !q.decision).length})` : ''}
                    </button>
                  ))}
                </div>
                {tab === 'overview' && <Overview data={data} go={setTab} />}
                {tab === 'pipeline' && <Pipeline data={data} go={setTab} />}
                {tab === 'issues' && <Issues data={data} reload={load} />}
                {tab === 'rejections' && <Rejections data={data} windowDays={windowDays} setWindowDays={setWindowDays} />}
                {tab === 'validation' && <Validation data={data} reqId={data.requisition.req_id} reload={load} />}
              </React.Fragment>
            )}
              </>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}

export default Dashboard;
