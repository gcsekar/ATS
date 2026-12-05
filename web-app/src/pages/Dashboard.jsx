import React, { useCallback, useEffect, useRef, useState } from 'react';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';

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
const TRUST_TONE = { High: 'ok', Medium: 'warn', 'Review needed': 'bad', 'Not checked': 'neutral' };
const STATUS_ICON = { 'On track': '✓', 'At risk': '⚠', 'Past target': '✕', Complete: '✓' };

const card = 'bg-white dark:bg-gray-800 shadow-xs rounded-xl border border-gray-200 dark:border-gray-700/60';
const h2 = 'text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-3';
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
    <div className={`${card} p-4 mb-6`}>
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
    <div className={`${card} p-4`}>
      <div className={h2}>{label}</div>
      <div className={`text-3xl font-bold ${tone === 'bad' ? 'text-red-600' : 'text-gray-800 dark:text-gray-100'}`}>{value}</div>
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
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <Stat label="Active candidates" value={t.active} note={`${t.candidates} submitted, ${t.rejected} rejected`} />
        <Stat label="Stages past target" value={t.stages_past_target} tone={t.stages_past_target ? 'bad' : undefined} note={pastNames.length ? pastNames.slice(0, 2).join(', ') + (pastNames.length > 2 ? '…' : '') : 'All on track'} />
        <Stat label="Open actions" value={t.open_actions} note={t.open_actions ? 'Follow up in Issues & actions' : 'Nothing waiting'} />
        <Stat label={`Rejections, last ${data.rejections.window_days} days`} value={data.rejections.total} note="See Rejections for reasons" />
      </div>
      <div className={`${card} p-5 mb-6`}>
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
        <div key={i.agent} className={`${card} p-5 mb-6`}>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <div className={h2 + ' mb-0'}>Recommendation · {i.agent} agent</div>
            <span className="flex items-center gap-2"><Pill tone="neutral">Confidence: {i.confidence}</Pill><Pill tone={TRUST_TONE[i.trust.level]}>Trust: {i.trust.level}</Pill></span>
          </div>
          <p className="text-sm text-gray-800 dark:text-gray-100">{i.recommendation}</p>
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
        <div className="p-4 pb-0"><div className={h2}>Pipeline health · select a stage for detail</div></div>
        <table className="table-auto w-full text-sm">
          <thead className="text-xs uppercase text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-700/60">
            <tr>{['Stage', 'Candidates', 'Median in stage', 'Target', 'Status', 'Change'].map((c) => <th key={c} className="px-4 py-2 text-left font-semibold whitespace-nowrap">{c}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.stage} tabIndex={0} onClick={() => setSel(i)} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setSel(i))}
                aria-label={`${r.stage}, select for detail`} className={`cursor-pointer border-b border-gray-100 dark:border-gray-700/60 hover:bg-gray-50 dark:hover:bg-gray-700/30 ${sel === i ? 'bg-violet-500/10' : ''}`}>
                <td className="px-4 py-3 font-medium text-gray-800 dark:text-gray-100">{r.stage}</td>
                <td className="px-4 py-3">
                  <div className="flex items-center gap-2"><span className="w-5 text-right">{r.candidates}</span>
                    <span className="h-2 w-24 rounded bg-gray-200 dark:bg-gray-700 overflow-hidden" aria-hidden="true"><i className="block h-full bg-violet-500" style={{ width: `${(r.candidates / max) * 100}%` }} /></span></div>
                </td>
                <td className="px-4 py-3">{r.terminal ? '—' : days(r.median_days)}</td>
                <td className="px-4 py-3">{r.terminal ? '—' : days(r.target_days)}</td>
                <td className="px-4 py-3">{STATUS_TONE[r.status] ? <Pill tone={STATUS_TONE[r.status]}>{STATUS_ICON[r.status]} {r.status}</Pill> : <span className={sub}>{r.status}</span>}</td>
                <td className="px-4 py-3 whitespace-nowrap text-gray-600 dark:text-gray-300">{r.terminal || !r.candidates ? '—' : changeText(r.change_days)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className={`${sub} p-4`}>Totals: {data.totals.active} active, {data.totals.rejected} rejected, {data.totals.hired} accepted. Days are rounded to one decimal.</p>
      </div>
      <div className={`${card} p-5 mt-6`} aria-live="polite">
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
      {data.findings.length === 0 && <div className={`${card} p-5 text-sm`}>No issues found. Nothing is past target and no agent has reported a bottleneck.</div>}
      {data.findings.map((f, i) => (
        <div key={f.key} className={`${card} p-5 mb-4 border-l-4 ${f.severity === 'high' ? 'border-l-red-500' : 'border-l-amber-500'}`}>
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
      <div className="flex items-center gap-2 mb-4 text-sm" role="group" aria-label="Rejection window">
        <span className={sub}>Window:</span>
        {[30, 90].map((w) => <button key={w} aria-pressed={windowDays === w} onClick={() => setWindowDays(w)}
          className={`btn-sm border-gray-200 dark:border-gray-700/60 ${windowDays === w ? 'bg-gray-900 text-gray-100 dark:bg-gray-100 dark:text-gray-800' : ''}`}>Last {w} days</button>)}
      </div>
      <div className="grid lg:grid-cols-3 gap-6">
        <div className={`${card} p-5 lg:col-span-2`}>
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
        <div className={`${card} p-5`}>
          <div className={h2}>Notice timeliness</div>
          {r.notice_timeliness ? null : <p className="text-sm text-gray-600 dark:text-gray-300">Not available yet. The date a rejection notice is sent to the candidate is not recorded.</p>}
        </div>
      </div>
      <div className={`${card} p-5 mt-6`}>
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
      <div className={`${card} p-5 mb-6`}>
        <div className={h2}>Trust for this run</div>
        <TrustBadge trust={v.trust} />
        <p className={`${sub} mt-2`}>High: every claim checked and none flagged. Medium: some points flagged or the run was partial. Review needed: the independent check found claims not backed by the data.</p>
      </div>
      <div className="grid lg:grid-cols-5 gap-6">
        <div className={`${card} p-5 lg:col-span-3`}>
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
        <div className={`${card} p-5 lg:col-span-2`}>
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
      <div className={`${card} p-5 mt-6`}>
        <div className={h2}>What this run cannot tell you</div>
        <ul className="list-disc pl-5 space-y-1 text-sm text-gray-800 dark:text-gray-100">{v.gaps.map((g) => <li key={g}>{g}</li>)}</ul>
      </div>
    </>
  );
}

function Dashboard() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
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
          <div className="px-4 sm:px-6 lg:px-8 py-8 w-full max-w-9xl mx-auto">
            <div className="sm:flex sm:justify-between sm:items-center mb-6">
              <h1 className="text-2xl md:text-3xl text-gray-800 dark:text-gray-100 font-bold mb-4 sm:mb-0">Dashboard</h1>
              {reqs.length > 0 && (
                <label className="text-sm text-gray-600 dark:text-gray-300">Requisition{' '}
                  <select className="form-select ml-2" value={reqId} onChange={(e) => setReqId(e.target.value)}>
                    {reqs.map((r) => <option key={r.req_id} value={r.req_id}>{r.req_id} · {r.title}</option>)}
                  </select>
                </label>
              )}
            </div>

            {error && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600">{error}</div>}
            {!data && !error && <p className="text-sm text-gray-500">Loading…</p>}
            {!data && error && reqs.length === 0 && <p className="text-sm text-gray-500">There are no active requisitions to show yet. Create one under Sourcing → Requisition.</p>}
            {switching && <p className="text-sm text-gray-500">Loading {reqId}…</p>}

            {data && !switching && (
              <React.Fragment key={data.requisition.req_id}>
                <RunHeader data={data} onValidation={() => setTab('validation')} />
                <div role="tablist" className="flex gap-1 overflow-x-auto border-b border-gray-200 dark:border-gray-700/60 mb-6">
                  {TABS.map(([k, label]) => (
                    <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
                      className={`px-4 py-2.5 text-sm whitespace-nowrap border-b-2 ${tab === k ? 'border-violet-500 font-semibold text-gray-800 dark:text-gray-100' : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700'}`}>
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
          </div>
        </main>
      </div>
    </div>
  );
}

export default Dashboard;
