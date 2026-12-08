import React, { useState, useEffect, useCallback, useMemo } from 'react';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import useCloseOnEscape from '../utils/useCloseOnEscape';
import aiIcon from '../images/ai_sparkle_icon.svg';

// Pages > Interviewers > List of Interviewers (KAN-38): the interviewers who can be scheduled. The id is generated.

const TYPE_STYLES = { Engineering: 'bg-sky-500/15 text-sky-600', 'Non-Engineering': 'bg-amber-500/15 text-amber-600' };
const EMPTY = { name: '', interview_type: '' };

export async function api(path = '', options) {
  const res = await fetch(`/api/interviewers${path}`, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.details = data?.details;
    throw err;
  }
  return data;
}

function InterviewerForm({ initial, onClose, onSaved }) {
  const isNew = !initial.interviewer_id;
  const [form, setForm] = useState({ name: initial.name, interview_type: initial.interview_type });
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
      await api(isNew ? '' : `/${initial.interviewer_id}`, { method: isNew ? 'POST' : 'PUT', body: JSON.stringify(form) });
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label={isNew ? 'New interviewer' : 'Edit interviewer'}>
      <form onSubmit={submit} className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-md p-6 space-y-4">
        <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">{isNew ? 'New interviewer' : `Edit ${initial.interviewer_id}`}</h2>
        {isNew && <div className="text-xs text-gray-500 dark:text-gray-400">The interviewer ID is generated when you save.</div>}
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="iv-name">Interviewer name <span className="text-red-500">*</span></label>
          <input id="iv-name" className="form-input w-full" maxLength={100} value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} autoFocus />
          {err('name')}
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="iv-type">Interview type <span className="text-red-500">*</span></label>
          <select id="iv-type" className="form-select w-full" value={form.interview_type} onChange={(e) => setForm((f) => ({ ...f, interview_type: e.target.value }))}>
            <option value="">Choose a type…</option>
            <option>Engineering</option>
            <option>Non-Engineering</option>
          </select>
          {err('interview_type')}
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

// The AI button: makes up a list of interviewers (KAN-39), given how many and what share are Engineering.
function GenerateDialog({ onClose, onDone }) {
  const [cfg, setCfg] = useState({ defaults: { count: 50, engineering_pct: 30 }, max_count: 500 });
  const [count, setCount] = useState(50);
  const [pct, setPct] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useCloseOnEscape(busy ? () => {} : onClose);

  useEffect(() => { api('/generate').then((c) => { setCfg(c); setCount(c.defaults.count); setPct(c.defaults.engineering_pct); }).catch(() => {}); }, []);

  const valid = Number.isInteger(count) && count >= 1 && count <= cfg.max_count && Number.isInteger(pct) && pct >= 0 && pct <= 100;
  const eng = valid ? Math.round((count * pct) / 100) : 0;

  const run = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try { onDone(await api('/generate', { method: 'POST', body: JSON.stringify({ count, engineering_pct: pct }) })); }
    catch (err) { setError(err.details ? Object.values(err.details).join('; ') : err.message); setBusy(false); }
  };
  const int = (set) => (e) => set(e.target.value === '' ? NaN : parseInt(e.target.value, 10));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label="Generate interviewers">
      <form onSubmit={run} className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-md p-6 space-y-4">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-gray-800 dark:text-gray-100"><img src={aiIcon} width={20} height={20} alt="" aria-hidden="true" />Generate interviewers</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Adds made-up interviewers to the list. Existing interviewers are kept. All interviewers are assumed to be in the USA on Pacific time (PST).</p>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="gen-count">Number of interviewers</label>
          <input id="gen-count" type="number" min={1} max={cfg.max_count} className="form-input w-full" value={Number.isNaN(count) ? '' : count} onChange={int(setCount)} autoFocus />
          <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">1–{cfg.max_count}. Default {cfg.defaults.count}.</div>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="gen-pct">Engineering interviewers (%)</label>
          <input id="gen-pct" type="number" min={0} max={100} className="form-input w-full" value={Number.isNaN(pct) ? '' : pct} onChange={int(setPct)} />
          <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">The rest are Non-Engineering. Default {cfg.defaults.engineering_pct}%.</div>
        </div>
        <div className="rounded-lg bg-gray-50 dark:bg-gray-900/40 px-3 py-2 text-sm text-gray-800 dark:text-gray-100" aria-live="polite">
          {valid ? <>This will add <strong>{count}</strong>: <strong>{eng}</strong> Engineering and <strong>{count - eng}</strong> Non-Engineering.</> : 'Enter a whole number of interviewers and a percentage from 0 to 100.'}
        </div>
        {error && <div className="text-sm text-red-500" role="alert">{error}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300 disabled:opacity-60" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" disabled={busy || !valid} className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60">{busy ? 'Generating…' : 'Generate'}</button>
        </div>
      </form>
    </div>
  );
}

function Interviewers() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);
  const [generating, setGenerating] = useState(false);
  const [notice, setNotice] = useState('');
  const [q, setQ] = useState('');
  const [type, setType] = useState('');

  const load = useCallback(async () => {
    try { setRows(await api()); setError(''); }
    catch (e) { setError(`Could not load interviewers: ${e.message}. Is the middleware running (cd middleware && npm start)?`); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const shown = useMemo(() => {
    const term = q.trim().toLowerCase();
    return rows.filter((r) => (!type || r.interview_type === type) && (!term || r.name.toLowerCase().includes(term) || r.interviewer_id.toLowerCase().includes(term)));
  }, [rows, q, type]);

  const removeAll = async () => {
    if (!window.confirm(`Delete all ${rows.length} interviewers? This also deletes every interviewer's unavailability windows. This cannot be undone.`)) return;
    try { const r = await api('', { method: 'DELETE' }); setNotice(`Deleted ${r.deleted} interviewers and their unavailability.`); setError(''); await load(); }
    catch (e) { setError(e.message); }
  };

  const remove = async (r) => {
    if (!window.confirm(`Delete ${r.name} (${r.interviewer_id})? This also deletes the interviewer's unavailability windows. This cannot be undone.`)) return;
    try { await api(`/${r.interviewer_id}`, { method: 'DELETE' }); setNotice(''); await load(); }
    catch (e) { setError(e.message); }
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
            <div className="sm:flex sm:justify-between sm:items-start mb-6 gap-4">
              <div className="mb-4 sm:mb-0">
                <h1 className="text-2xl md:text-3xl text-gray-800 dark:text-gray-100 font-bold">List of Interviewers</h1>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1 max-w-3xl">The people who interview candidates. Set when each one is unavailable under Settings → Interviewers → Availability.</p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button className="btn px-2.5 border-violet-500/40 text-violet-600 hover:bg-violet-500/10" onClick={() => setGenerating(true)} aria-haspopup="dialog" title="Generate interviewers">
                  <img src={aiIcon} width={20} height={20} alt="" aria-hidden="true" />
                  <span className="sr-only">Generate interviewers</span>
                </button>
                <button className="btn border-red-500/40 text-red-500 hover:bg-red-500/10 disabled:opacity-60" disabled={rows.length === 0} onClick={removeAll}>Delete all</button>
                <button className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white" onClick={() => setEditing(EMPTY)}>New interviewer</button>
              </div>
            </div>

            {error && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600" role="alert">{error}</div>}
            {notice && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-emerald-500/10 text-emerald-600" role="status">{notice}</div>}

            <div className="flex flex-wrap items-center gap-2 mb-3 text-sm">
              <input className="form-input w-64" aria-label="Search interviewers" placeholder="Search by name or ID" value={q} onChange={(e) => setQ(e.target.value)} />
              <select className="form-select" aria-label="Interview type" value={type} onChange={(e) => setType(e.target.value)}>
                <option value="">All types</option>
                <option>Engineering</option>
                <option>Non-Engineering</option>
              </select>
              <span className="text-xs text-gray-500 dark:text-gray-400">{shown.length} of {rows.length}</span>
            </div>

            <div className="bg-white dark:bg-gray-800 shadow-xs rounded-xl overflow-x-auto">
              <table className="table-auto w-full">
                <thead className="border-b border-gray-100 dark:border-gray-700/60">
                  <tr><th className={th}>Interviewer ID</th><th className={th}>Interviewer name</th><th className={th}>Interview type</th><th className={th}>Actions</th></tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700/60">
                  {shown.map((r) => (
                    <tr key={r.interviewer_id}>
                      <td className={`${td} font-mono text-xs whitespace-nowrap`}>{r.interviewer_id}</td>
                      <td className={td}>{r.name}</td>
                      <td className={td}><span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${TYPE_STYLES[r.interview_type]}`}>{r.interview_type}</span></td>
                      <td className={`${td} whitespace-nowrap`}>
                        <button className="btn-sm border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300 mr-2" onClick={() => setEditing(r)}>Edit</button>
                        <button className="btn-sm border-gray-200 dark:border-gray-700/60 text-red-600 hover:text-red-700" onClick={() => remove(r)}>Delete</button>
                      </td>
                    </tr>
                  ))}
                  {!loading && shown.length === 0 && <tr><td className="px-4 py-8 text-sm text-center text-gray-500" colSpan={4}>{rows.length ? 'No interviewer matches the search.' : 'No interviewers yet. Add the first one with “New interviewer”.'}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </main>
      </div>
      {editing && <InterviewerForm initial={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setNotice(''); load(); }} />}
      {generating && <GenerateDialog onClose={() => setGenerating(false)} onDone={(g) => { setGenerating(false); setNotice(`Added ${g.created} interviewers: ${g.engineering} Engineering and ${g.non_engineering} Non-Engineering.`); load(); }} />}
    </div>
  );
}

export default Interviewers;
