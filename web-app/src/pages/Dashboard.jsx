import React, { useCallback, useEffect, useRef, useState } from 'react';

import { useSearchParams } from 'react-router-dom';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import { Linkified as L, CandidateLink, RequisitionLink, Pill, Stat, TRUST_TONE, TrustBadge, api, card, h2, plural, sub, when } from '../partials/dashboard/shared';

// KAN-31: one data model from /api/dashboard, shown as several views for hiring managers and recruiters.
// "What happened" (run) and "how much to trust it" (validation) are kept apart, with a trust badge on every screen.
// KAN-44: the requisition summary panels sit above the tabs. Run Analysis and Run Summary live on their own page (KAN-45).

const TABS = [['overview', 'Overview'], ['pipeline', 'Pipeline'], ['issues', 'Issues & Actions'], ['rejections', 'Rejection'], ['validation', 'Validation']];

const STATUS_TONE = { 'On track': 'ok', 'At risk': 'warn', 'Past target': 'bad', Complete: 'ok' };
const STATUS_ICON = { 'On track': '✓', 'At risk': '⚠', 'Past target': '✕', Complete: '✓' };
const days = (d) => (d === null || d === undefined ? '—' : `${Number.isInteger(d) ? d : d.toFixed(1)} ${d === 1 ? 'day' : 'days'}`);
const changeText = (c) => (c === null || c === undefined ? 'No earlier run' : c === 0 ? 'No change' : `${c > 0 ? '+' : '−'}${Math.abs(c)} ${Math.abs(c) === 1 ? 'day' : 'days'} vs last run`);

function RunHeader({ data, onValidation }) {
  const { requisition: r, header: h, trust } = data;
  const run = h.run;
  return (
    <div className={`${card} p-3`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-lg font-semibold text-gray-800 dark:text-gray-100">{r.title} · <RequisitionLink id={r.req_id} /></div>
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

// KAN-44: the requisition at a glance, above the tabs: requisition info, active candidates, stages past target, open actions, rejections.
// 'pipeline_health' -> 'Pipeline Health'
const agentName = (a) => a.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

function SummaryPanels({ data, onValidation, collapsed, onToggle }) {
  const { totals: t, requisition: r } = data;
  const pastNames = data.pipeline.filter((s) => s.status === 'Past target').map((s) => s.stage);
  // An 8-column, 2-row grid: the requisition takes 4 columns across both rows; each of the four stats takes one 2-column cell in the other half.
  const cell = 'lg:col-span-2 [&>div]:h-full';
  // One dropdown around the whole section: the summary line stays visible, the panels fold away inside it (no separate button row).
  return (
    <details open={!collapsed} onToggle={(e) => onToggle(!e.currentTarget.open)} className="mb-3 group">
      <summary className={`${card} px-3 py-2 flex flex-wrap items-center justify-between gap-2 cursor-pointer list-none [&::-webkit-details-marker]:hidden`}>
        <div className="text-sm text-gray-800 dark:text-gray-100">
          {collapsed ? (
            <>
              <span className="font-semibold">{r.title} · <RequisitionLink id={r.req_id} /></span>
              <span className={`${sub} ml-3`}>{t.active} active · {t.stages_past_target} stages past target · {t.open_actions} open actions · {data.rejections.total} rejections ({data.rejections.window_days} days) · Trust: {data.trust.level}</span>
            </>
          ) : <span className="font-semibold">Requisition summary</span>}
        </div>
        <span className="text-sm text-violet-600">{collapsed ? 'Show summary ▾' : 'Hide summary ▴'}</span>
      </summary>
      <div className="mt-3">
      <div className="grid grid-cols-2 lg:grid-cols-8 gap-3">
      <div className="col-span-2 lg:col-span-4 lg:row-span-2 [&>div]:h-full"><RunHeader data={data} onValidation={onValidation} /></div>
      <div className={cell}><Stat label="Active candidates" value={t.active} note={`${t.candidates} submitted, ${t.rejected} rejected`} /></div>
      <div className={cell}><Stat label="Stages past target" value={t.stages_past_target} tone={t.stages_past_target ? 'bad' : undefined} note={pastNames.length ? pastNames.slice(0, 2).join(', ') + (pastNames.length > 2 ? '…' : '') : 'All on track'} /></div>
      <div className={cell}><Stat label="Open actions" value={t.open_actions} note={t.open_actions ? 'Follow up in Issues & Actions' : 'Nothing waiting'} /></div>
      <div className={cell}><Stat label={`Rejections, last ${data.rejections.window_days} days`} value={data.rejections.total} note="See Rejection for reasons" /></div>
      </div>
      </div>
    </details>
  );
}

// KAN-47: the Pipeline Health agent's recommendation for this requisition, right above the tabs.
const RISK_TONE = { low: 'ok', medium: 'warn', high: 'bad' };

function RequisitionHealth({ data }) {
  const h = data.requisition_health;
  const timing = !h ? '' : h.still_needed === 0 ? 'All roles are filled.' : h.overdue ? `Target close date (${h.target_close_date}) passed ${Math.abs(h.days_remaining)} days ago.`
    : h.days_remaining === null ? '' : `${days(h.days_remaining)} left until the target close date (${h.target_close_date}).`;
  return (
    <div className={`${card} p-4 mb-3`}>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className={h2 + ' mb-0'}>Requisition health</div>
        {h && (
          <span className="flex flex-wrap items-center gap-2">
            {h.risk_level && <Pill tone={RISK_TONE[h.risk_level]}>{h.risk_level === 'low' ? 'Low' : h.risk_level === 'medium' ? 'Medium' : 'High'} risk</Pill>}
            <Pill tone="neutral">Confidence: {h.confidence}</Pill><Pill tone={TRUST_TONE[h.trust.level]}>Trust: {h.trust.level}</Pill>
          </span>
        )}
      </div>
      {!h ? <p className="text-sm text-gray-600 dark:text-gray-300">The Pipeline Health agent has not analysed this requisition yet. Run the agents (python -m orchestrator) and its recommendation will appear here.</p> : (
        <>
          <p className="text-sm text-gray-800 dark:text-gray-100 whitespace-pre-wrap"><L text={h.recommendation} /></p>
          {timing && <p className={`${sub} mt-2`}>{timing}</p>}
          <details className="mt-3 text-sm">
            <summary className="cursor-pointer text-violet-600">View how this was worked out</summary>
            <div className="mt-2 space-y-2 text-gray-700 dark:text-gray-300">
              {h.distribution && <p><strong>Where candidates are:</strong> <L text={h.distribution} /></p>}
              {h.sla_adherence && <p><strong>SLA adherence:</strong> <L text={h.sla_adherence} /></p>}
              {h.risk_drivers.length > 0 && <div><strong>What drives the risk</strong><ul className="list-disc pl-5">{h.risk_drivers.map((x, k) => <li key={k}><L text={x} /></li>)}</ul></div>}
              {h.candidates_by_stage && <p><strong>Active candidates by step:</strong> {Object.entries(h.candidates_by_stage).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none'}</p>}
              {h.expected_hires_before_target !== null && <p><strong>Expected hires before the target date:</strong> {h.expected_hires_before_target}{h.median_days_to_fill !== null ? ` · typical time to fill ${days(h.median_days_to_fill)}` : ''}</p>}
              {h.leading_candidates.length > 0 && (
                <div><strong>Candidates most likely to be hired in time</strong>
                  <ul className="list-disc pl-5">{h.leading_candidates.map((c) => <li key={c.candidate_id}><CandidateLink id={c.candidate_id} /> in {c.current_stage} ({days(c.days_in_step)}): {c.chance_hired_before_target_pct}% chance of being hired before the target date</li>)}</ul></div>
              )}
              {h.based_on && <p className={sub}>Simulated {h.based_on.simulated_trials} times from {h.based_on.past_candidates} candidates in {plural(h.based_on.similar_requisitions, 'similar past requisition')}.{h.thin_history_steps.length ? ` Little history for: ${h.thin_history_steps.join(', ')}.` : ''}</p>}
              <ul className="list-disc pl-5">{h.evidence.map((e, k) => <li key={k}>{e.type === 'stat' ? `${e.ref}: ${e.value}` : e.type === 'candidates' ? `${e.ref}: ${(e.candidate_ids ?? []).length} candidates` : <><L text={e.ref} />: <L text={e.text ?? ''} /></>}</li>)}</ul>
              {h.alternative && <p><strong>Cheaper alternative:</strong> <L text={h.alternative.description} /> <em><L text={h.alternative.tradeoff} /></em></p>}
            </div>
          </details>
        </>
      )}
    </div>
  );
}

function Overview({ data, go }) {
  const { findings, agent_insights: ai } = data;
  const top = findings[0];
  const [agent, setAgent] = useState(ai[0]?.agent);
  const cur = ai.find((i) => i.agent === agent) ?? ai[0];
  return (
    <>
      <div className={`${card} p-4 mb-3`}>
        <div className={h2}>Top issue this week</div>
        {top ? (
          <>
            <p className="text-gray-800 dark:text-gray-100"><strong><L text={top.title} />.</strong> <L text={top.body} /></p>
            <p className="mt-2 text-sm"><strong>Suggested action:</strong> <L text={top.action} /></p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white" onClick={() => go('issues')}>Review issue</button>
              <span className={sub}>Owner: {top.owner} · Confidence: {top.confidence} · Trust: {data.trust.level}</span>
            </div>
          </>
        ) : <p className="text-sm text-gray-600 dark:text-gray-300">Nothing is past target right now.</p>}
      </div>
      <div className={card}>
        <div className="p-3 pb-0"><div className={h2}>Recommendations by agent</div></div>
        {ai.length === 0 ? <p className="p-4 pt-1 text-sm text-gray-600 dark:text-gray-300">No agent recommendations for this requisition yet.</p> : (
          <>
            <div role="tablist" aria-label="Agent" className="flex gap-1 overflow-x-auto border-b border-gray-200 dark:border-gray-700/60 px-3">
              {ai.map((i) => (
                <button key={i.agent} role="tab" aria-selected={cur.agent === i.agent} onClick={() => setAgent(i.agent)}
                  className={`px-3 py-2 text-sm whitespace-nowrap border-b-2 -mb-px ${cur.agent === i.agent ? 'border-violet-500 font-semibold text-gray-800 dark:text-gray-100' : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700'}`}>{agentName(i.agent)}</button>
              ))}
            </div>
            <div role="tabpanel" className="p-4">
              <div className="flex flex-wrap items-center gap-2 mb-2"><Pill tone="neutral">Confidence: {cur.confidence}</Pill><Pill tone={TRUST_TONE[cur.trust.level]}>Trust: {cur.trust.level}</Pill></div>
              <p className="text-sm text-gray-800 dark:text-gray-100 whitespace-pre-wrap"><L text={cur.recommendation} /></p>
              <details className="mt-3 text-sm">
                <summary className="cursor-pointer text-violet-600">View evidence and alternative</summary>
                <div className="mt-2 space-y-2 text-gray-700 dark:text-gray-300">
                  <div className={sub}>{cur.trust.reason}{cur.candidates_analyzed ? ` Based on ${cur.candidates_analyzed} candidates` : ''}{cur.history ? ` and ${plural(cur.history.requisitions, 'similar past requisition')}.` : '.'}</div>
                  <ul className="list-disc pl-5">
                    {cur.evidence.map((e, k) => <li key={k}>{e.type === 'stat' ? `${e.ref}: ${e.value}` : e.type === 'candidates'
                      ? <>{e.ref}: {(e.candidate_ids ?? []).length} candidates{(e.candidate_ids ?? []).length > 0 && <> (</>}{(e.candidate_ids ?? []).slice(0, 12).map((id, j) => <React.Fragment key={id}>{j > 0 && ', '}<CandidateLink id={id} /></React.Fragment>)}{(e.candidate_ids ?? []).length > 12 ? ', …' : ''}{(e.candidate_ids ?? []).length > 0 && <>)</>}</>
                      : <><L text={e.ref} />: <L text={e.text ?? ''} /></>}</li>)}
                  </ul>
                  {cur.alternative && <p><strong>Cheaper alternative:</strong> <L text={cur.alternative.description} /> <em><L text={cur.alternative.tradeoff} /></em></p>}
                </div>
              </details>
            </div>
          </>
        )}
      </div>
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
            <h3 className="font-semibold text-gray-800 dark:text-gray-100">{i + 1}. <L text={f.title} /></h3>
            <span className="flex items-center gap-2"><Pill tone={f.severity === 'high' ? 'bad' : 'warn'}>{f.severity === 'high' ? 'High impact' : 'Medium impact'}</Pill><Pill>Confidence: {f.confidence}</Pill></span>
          </div>
          <p className="mt-1 text-sm text-gray-700 dark:text-gray-300"><L text={f.body} /></p>
          <p className={`${sub} mt-1`}>Impact: <L text={f.impact_text} /></p>
          <p className="mt-2 text-sm"><strong>Suggested action:</strong> <L text={f.action} /></p>
          <p className="text-sm"><strong>Suggested owner:</strong> {f.owner}</p>
          <div className="mt-3"><ActionControl f={f} data={data} reqId={reqId} reload={reload} /></div>
          <details className="mt-3 text-sm"><summary className="cursor-pointer text-violet-600">View evidence</summary><p className="mt-2 text-gray-700 dark:text-gray-300"><L text={f.evidence} />{f.data_points ? ` Data points: ${f.data_points}.` : ''}</p></details>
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
              <div><div className="font-medium text-gray-800 dark:text-gray-100">{c.name}</div><div className={sub}><L text={c.detail} /></div></div>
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
              <p className="mt-1 text-gray-700 dark:text-gray-300"><L text={q.text} /></p>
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
        <ul className="list-disc pl-5 space-y-1 text-sm text-gray-800 dark:text-gray-100">{v.gaps.map((g) => <li key={g}><L text={g} /></li>)}</ul>
      </div>
    </>
  );
}

function Dashboard() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [tab, setTab] = useState('overview');
  const [collapsed, setCollapsed] = useState(false); // the summary panels fold away once a tab is chosen, so the tab content is higher up
  const pick = (k) => { setTab(k); setCollapsed(true); };
  const [searchParams] = useSearchParams();
  const [reqId, setReqId] = useState(searchParams.get('req') || ''); // ?req=REQ-0007 opens that requisition (from Sourcing Flow)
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
            {/* One row: the page title and the requisition picker. The Run views moved to Dashboard | Run Analysis (KAN-45). */}
            <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-1 border-b border-gray-200 dark:border-gray-700/60 mb-3">
              <h1 className="text-xl md:text-2xl text-gray-800 dark:text-gray-100 font-bold pb-1.5">Dashboard</h1>
              {reqs.length > 0 && (
                <label className="text-sm text-gray-600 dark:text-gray-300 pb-1.5">Requisition{' '}
                  <select className="form-select ml-2 py-1" value={reqId} onChange={(e) => setReqId(e.target.value)}>
                    {reqs.map((r) => <option key={r.req_id} value={r.req_id}>{r.req_id} · {r.title}</option>)}
                  </select>
                </label>
              )}
            </div>

            {error && <div className="mb-3 px-3 py-2 rounded-lg text-sm bg-red-500/10 text-red-600">{error}</div>}
            {!data && !error && <p className="text-sm text-gray-500">Loading…</p>}
            {!data && error && reqs.length === 0 && <p className="text-sm text-gray-500">There are no active requisitions to show yet. Create one under Sourcing → Requisition.</p>}
            {switching && <p className="text-sm text-gray-500">Loading {reqId}…</p>}

            {data && !switching && (
              <React.Fragment key={data.requisition.req_id}>
                <SummaryPanels data={data} onValidation={() => pick('validation')} collapsed={collapsed} onToggle={setCollapsed} />
                <RequisitionHealth data={data} />
                <div role="tablist" className="flex gap-1 overflow-x-auto border-b border-gray-200 dark:border-gray-700/60 mb-3">
                  {TABS.map(([k, label]) => (
                    <button key={k} role="tab" aria-selected={tab === k} onClick={() => pick(k)}
                      className={`px-3 py-2 text-sm whitespace-nowrap border-b-2 ${tab === k ? 'border-violet-500 font-semibold text-gray-800 dark:text-gray-100' : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700'}`}>
                      {label}{k === 'validation' && data.validation.flagged.some((q) => !q.decision) ? ` (${data.validation.flagged.filter((q) => !q.decision).length})` : ''}
                    </button>
                  ))}
                </div>
                {tab === 'overview' && <Overview data={data} go={pick} />}
                {tab === 'pipeline' && <Pipeline data={data} go={pick} />}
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
