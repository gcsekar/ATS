import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import useCloseOnEscape from '../utils/useCloseOnEscape';
import { CandidateCard, CandidateDetails, toStages } from './SourcingFlow';

const PAGE_SIZE = 25;
const TIERS = ['High', 'Medium', 'Low'];

async function call(path, opts) {
  const res = await fetch(path, opts && { headers: { 'Content-Type': 'application/json' }, ...opts });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.details = data?.details;
    throw err;
  }
  return data;
}

const QUALITY_TONE = { High: 'bg-emerald-500/15 text-emerald-600', Medium: 'bg-amber-500/15 text-amber-600', Low: 'bg-red-500/15 text-red-600' };

// Dialog to configure and run the historical data generation.
function GenerateDialog({ cfg, hasData, onClose, onDone }) {
  const d = cfg.defaults;
  const [f, setF] = useState({ total: d.total, High: d.mix.High, Medium: d.mix.Medium, Low: d.mix.Low, right_channel_pct: d.right_channel_pct, engineering_pct: d.engineering_pct, min_profiles: d.min_profiles });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useCloseOnEscape(busy ? () => {} : onClose);

  const set = (k) => (e) => setF((x) => ({ ...x, [k]: parseInt(e.target.value, 10) }));
  const sum = TIERS.reduce((a, t) => a + (f[t] || 0), 0);
  const ok = Number.isInteger(f.total) && f.total >= 1 && f.total <= cfg.max_total && sum === 100 && Number.isInteger(f.min_profiles) && f.min_profiles >= 15
    && [f.right_channel_pct, f.engineering_pct].every((v) => Number.isInteger(v) && v >= 0 && v <= 100);

  const run = async () => {
    setBusy(true);
    setError('');
    try {
      const stats = await call('/api/history/requisitions', {
        method: 'POST',
        body: JSON.stringify({ total: f.total, mix: { High: f.High, Medium: f.Medium, Low: f.Low }, right_channel_pct: f.right_channel_pct, engineering_pct: f.engineering_pct, min_profiles: f.min_profiles }),
      });
      onDone(stats);
    } catch (e) {
      setError(e.details ? Object.values(e.details).join('; ') : e.message);
      setBusy(false);
    }
  };

  const num = (label, k, hint, props = {}) => (
    <div>
      <label className="block text-sm font-medium mb-1" htmlFor={`h-${k}`}>{label}</label>
      <input id={`h-${k}`} type="number" className="form-input w-full" value={Number.isNaN(f[k]) ? '' : f[k]} onChange={set(k)} {...props} />
      {hint && <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">{hint}</div>}
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4">
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-xl max-h-full overflow-y-auto p-6 space-y-4" role="dialog" aria-modal="true" aria-label="Generate historical data">
        <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">Generate historical data</h2>
        {hasData && <div className="px-3 py-2 rounded-lg text-sm bg-amber-500/10 text-amber-600">This replaces the existing historical requisitions and candidates.</div>}
        <div className="grid sm:grid-cols-2 gap-4">
          {num('Number of roles (requisitions)', 'total', `1–${cfg.max_total}`, { min: 1, max: cfg.max_total })}
          {num('Minimum profiles per requisition', 'min_profiles', 'At least 15; each requisition gets 0–10 more', { min: 15 })}
        </div>
        <div>
          <div className="text-sm font-medium mb-1">Requisition quality mix (%)</div>
          <div className="grid grid-cols-3 gap-3">
            {TIERS.map((t) => (
              <div key={t}>
                <label className="block text-xs text-gray-500 mb-1" htmlFor={`h-${t}`}>{t}</label>
                <input id={`h-${t}`} type="number" min={0} max={100} className="form-input w-full" value={Number.isNaN(f[t]) ? '' : f[t]} onChange={set(t)} />
              </div>
            ))}
          </div>
          <div className={`text-xs mt-1 ${sum === 100 ? 'text-gray-500' : 'text-red-500'}`}>Total {sum}% {sum === 100 ? '' : '— must add up to 100'}</div>
        </div>
        <div className="grid sm:grid-cols-2 gap-4">
          {num('Candidates from the right sourcing channel (%)', 'right_channel_pct', 'Right = channel type matches the role family (or Both)', { min: 0, max: 100 })}
          {num('Engineering roles (%)', 'engineering_pct', 'The rest are Non-Engineering', { min: 0, max: 100 })}
        </div>
        <div className="text-xs text-gray-500 dark:text-gray-400">
          Low quality requisitions never have accepted offers from a wrong channel; Medium and High quality ones always have at least one accepted offer. Profiles and notes are generated from templates (no AI calls).
        </div>
        {error && <div className="text-sm text-red-500" role="alert">{error}</div>}
        {busy && <div className="text-xs text-gray-500">Generating… this can take a few seconds.</div>}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60" disabled={!ok || busy} onClick={run}>
            {busy ? 'Generating…' : 'Generate historical data'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Read-only version of the Sourcing Flow board for one historical requisition.
function HistoryBoard({ req, stages, candidates, onOpen }) {
  const known = useMemo(() => new Set(stages.flatMap((s) => [s.name, ...s.substeps])), [stages]);
  const other = candidates.filter((c) => !known.has(c.stage));
  const col = 'w-72 shrink-0 rounded-xl bg-gray-50 dark:bg-gray-900/40 p-3 min-h-[40vh]';
  return (
    <div className="flex items-stretch gap-3 overflow-x-auto pb-4" aria-label={`Candidates of ${req.req_id} by stage`}>
      {stages.map((s, i) => {
        const inStage = candidates.filter((c) => c.stage === s.name || s.substeps.includes(c.stage));
        return (
          <section key={`${s.name}-${i}`} className={col} aria-label={s.name}>
            <div className="flex items-baseline justify-between mb-3">
              <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-100">{s.name}</h2>
              <div className="text-xs text-gray-500 whitespace-nowrap">{inStage.length} · SLA {s.sla_days}d</div>
            </div>
            <div className="space-y-2">
              {inStage.map((c) => <CandidateCard key={c.candidate_id} c={c} sub={c.stage !== s.name ? c.stage : null} onOpen={(x) => onOpen(x.candidate_id)} />)}
              {inStage.length === 0 && <div className="text-xs text-gray-400 py-2">No candidates</div>}
            </div>
          </section>
        );
      })}
      {other.length > 0 && (
        <section className={col} aria-label="Other stages">
          <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-100 mb-1">Other</h2>
          <div className="text-[11px] text-gray-400 mb-3">Stage no longer in the flow</div>
          <div className="space-y-2">{other.map((c) => <CandidateCard key={c.candidate_id} c={c} onOpen={(x) => onOpen(x.candidate_id)} />)}</div>
        </section>
      )}
    </div>
  );
}

function RequisitionHistory() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [cfg, setCfg] = useState(null);
  const [rows, setRows] = useState([]);
  const [stages, setStages] = useState([]);
  const [candidates, setCandidates] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showGen, setShowGen] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [query, setQuery] = useState('');
  const [quality, setQuality] = useState('');
  const [page, setPage] = useState(0);
  const [searchParams, setSearchParams] = useSearchParams();
  const selected = searchParams.get('req') || '';
  const setSelected = (v) => setSearchParams(v ? { req: v } : {}, { replace: true });

  const load = useCallback(async () => {
    try {
      const [c, list, sla] = await Promise.all([call('/api/history/requisitions/config'), call('/api/history/requisitions'), call('/api/sla-targets')]);
      setCfg(c);
      setRows(list);
      setStages(toStages(sla.steps));
      setError('');
    } catch (e) {
      setError(`Could not load data: ${e.message}. Is the middleware running (cd middleware && npm start)?`);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!selected) return setCandidates([]);
    call(`/api/candidates?req_id=${selected}`).then(setCandidates).catch((e) => setError(e.message));
  }, [selected]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => (!quality || r.jd_quality === quality) && (!q || `${r.req_id} ${r.title} ${r.level} ${r.role_family}`.toLowerCase().includes(q)));
  }, [rows, query, quality]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const shown = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  useEffect(() => { setPage(0); }, [query, quality]);

  const req = rows.find((r) => r.req_id === selected);

  const generated = async (s) => {
    setShowGen(false);
    setSelected('');
    setNotice(`Generated ${s.requisitions} requisitions with ${s.candidates} candidates (${s.accepted} accepted offers, ${s.rejected} rejections).`);
    await load();
  };
  const clearAll = async () => {
    if (!window.confirm('Delete all historical requisitions and candidates? This cannot be undone.')) return;
    try { await call('/api/history/requisitions', { method: 'DELETE' }); setSelected(''); setNotice('Historical data deleted.'); await load(); } catch (e) { setError(e.message); }
  };

  const th = 'px-4 py-3 text-left text-xs font-semibold uppercase text-gray-500 whitespace-nowrap';
  const td = 'px-4 py-3 text-sm text-gray-800 dark:text-gray-100';

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      <div className="relative flex flex-col flex-1 overflow-y-auto overflow-x-hidden">
        <Header sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
        <main className="grow">
          <div className="px-4 sm:px-6 lg:px-8 py-8 w-full max-w-9xl mx-auto">
            <div className="sm:flex sm:justify-between sm:items-center mb-6">
              <div>
                <h1 className="text-2xl md:text-3xl text-gray-800 dark:text-gray-100 font-bold">Requisition History</h1>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Historical requisitions and candidates across the sourcing flow, with notes for each step.</p>
              </div>
              <div className="flex gap-2 mt-4 sm:mt-0">
                <button className="btn border-red-500/40 text-red-500 hover:bg-red-500/10 disabled:opacity-60" disabled={rows.length === 0} onClick={clearAll}>Delete all</button>
                <button className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60"
                  disabled={!cfg || stages.length === 0} onClick={() => setShowGen(true)} aria-haspopup="dialog"
                  title={stages.length === 0 ? 'Define SLA Targets first' : undefined}>
                  Generate historical data
                </button>
              </div>
            </div>

            {error && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600" role="alert">{error}</div>}
            {notice && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-emerald-500/10 text-emerald-600" role="status">{notice}</div>}
            {!loading && !error && stages.length === 0 && (
              <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-amber-500/10 text-amber-600">No sourcing stages are defined yet. Add them under Settings → Sourcing → SLA Targets.</div>
            )}

            {req ? (
              <>
                <div className="flex items-center justify-between gap-4 mb-4">
                  <div>
                    <div className="text-lg font-semibold text-gray-800 dark:text-gray-100">{req.req_id} · {req.title}</div>
                    <div className="text-xs text-gray-500 dark:text-gray-400">
                      {req.role_family} · {req.level} · {req.num_roles} {req.num_roles === 1 ? 'role' : 'roles'} · {req.jd_quality} quality · {req.candidate_count} candidates · {req.accepted_count} accepted · {req.rejected_count} rejected · opened {new Date(req.opened_at).toLocaleDateString()}
                    </div>
                  </div>
                  <button className="btn shrink-0 border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={() => setSelected('')}>← All requisitions</button>
                </div>
                <HistoryBoard req={req} stages={stages} candidates={candidates} onOpen={setOpenId} />
              </>
            ) : (
              <>
                <div className="flex flex-wrap gap-3 mb-4">
                  <input className="form-input w-72" placeholder="Search by ID, title, level…" aria-label="Search requisitions" value={query} onChange={(e) => setQuery(e.target.value)} />
                  <select className="form-select" aria-label="Filter by quality" value={quality} onChange={(e) => setQuality(e.target.value)}>
                    <option value="">All qualities</option>
                    {TIERS.map((t) => <option key={t} value={t}>{t} quality</option>)}
                  </select>
                  <div className="text-sm text-gray-500 self-center">{filtered.length} requisitions</div>
                </div>
                <div className="bg-white dark:bg-gray-800 shadow-xs rounded-xl overflow-x-auto">
                  <table className="table-auto w-full">
                    <thead className="border-b border-gray-100 dark:border-gray-700/60">
                      <tr>
                        <th className={th}>Req ID</th><th className={th}>Title</th><th className={th}>Family</th><th className={th}>Level</th>
                        <th className={th}>Quality</th><th className={th}>Roles</th><th className={th}>Candidates</th><th className={th}>Accepted</th><th className={th}>Rejected</th><th className={th}>Opened</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-gray-700/60">
                      {shown.map((r) => (
                        <tr key={r.req_id} className="cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-900/30" tabIndex={0} onClick={() => setSelected(r.req_id)} onKeyDown={(e) => { if (e.key === 'Enter') setSelected(r.req_id); }}>
                          <td className={`${td} whitespace-nowrap font-medium`}>{r.req_id}</td>
                          <td className={td}>{r.title}</td>
                          <td className={td}>{r.role_family}</td>
                          <td className={`${td} whitespace-nowrap`}>{r.level}</td>
                          <td className={td}><span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${QUALITY_TONE[r.jd_quality]}`}>{r.jd_quality}</span></td>
                          <td className={td}>{r.num_roles}</td>
                          <td className={td}>{r.candidate_count}</td>
                          <td className={td}>{r.accepted_count}</td>
                          <td className={td}>{r.rejected_count}</td>
                          <td className={`${td} whitespace-nowrap`}>{new Date(r.opened_at).toLocaleDateString()}</td>
                        </tr>
                      ))}
                      {!loading && shown.length === 0 && (
                        <tr><td className="px-4 py-8 text-sm text-center text-gray-500" colSpan={10}>{rows.length === 0 ? 'No historical data yet. Click “Generate historical data”.' : 'No requisitions match.'}</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
                {filtered.length > PAGE_SIZE && (
                  <div className="flex items-center justify-end gap-3 mt-4 text-sm">
                    <button className="btn-sm border-gray-200 dark:border-gray-700/60 disabled:opacity-60" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
                    <span className="text-gray-500">Page {page + 1} of {pages}</span>
                    <button className="btn-sm border-gray-200 dark:border-gray-700/60 disabled:opacity-60" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next</button>
                  </div>
                )}
              </>
            )}
          </div>
        </main>
      </div>

      {openId && <CandidateDetails candidateId={openId} nextStage={() => undefined} canAct={false} onClose={() => setOpenId(null)} />}
      {showGen && cfg && <GenerateDialog cfg={cfg} hasData={rows.length > 0} onClose={() => setShowGen(false)} onDone={generated} />}
    </div>
  );
}

export default RequisitionHistory;
