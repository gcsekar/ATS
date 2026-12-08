import React, { useState, useEffect, useCallback, useMemo } from 'react';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import useCloseOnEscape from '../utils/useCloseOnEscape';

// Settings > Candidate > Rejection Code & Reasons: the controlled list of why a candidate is rejected or declines an offer.
// Each rejection stores one code. Notes that arrive without a code are coded by the first active code (in this order) whose pattern matches.

const GROUP_STYLES = {
  Offer: 'bg-violet-500/15 text-violet-600', Sourcing: 'bg-emerald-500/15 text-emerald-600', 'Job description': 'bg-amber-500/15 text-amber-600',
  Technical: 'bg-sky-500/15 text-sky-600', Leadership: 'bg-indigo-500/15 text-indigo-600', 'Soft skills': 'bg-pink-500/15 text-pink-600', Other: 'bg-gray-500/15 text-gray-600 dark:text-gray-300',
};
const EMPTY = { code: '', label: '', group: '', pattern: '', is_active: true };

async function api(path = '', options) {
  const res = await fetch(`/api/reject-reasons${path}`, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.details = data?.details;
    throw err;
  }
  return data;
}

// Same matching as the server: case-insensitive regular expression; an invalid one matches nothing.
const matches = (pattern, text) => { if (!pattern || !text) return false; try { return new RegExp(pattern, 'i').test(text); } catch { return false; } };
const patternError = (pattern) => { try { new RegExp(pattern, 'i'); return ''; } catch { return 'This is not a valid regular expression.'; } };

function ReasonForm({ initial, groups, onClose, onSaved }) {
  const isNew = !initial.code;
  const [form, setForm] = useState(initial);
  const [errors, setErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [saving, setSaving] = useState(false);
  const [sample, setSample] = useState('');
  useCloseOnEscape(onClose);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const livePatternError = patternError(form.pattern);
  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    setSubmitError('');
    try {
      await api(isNew ? '' : `/${encodeURIComponent(initial.code)}`, { method: isNew ? 'POST' : 'PUT', body: JSON.stringify(form) });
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label={isNew ? 'New rejection code' : `Edit ${initial.code}`}>
      <form onSubmit={submit} className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-xl max-h-full overflow-y-auto p-6 space-y-4">
        <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">{isNew ? 'New rejection code' : `Edit ${initial.code}`}</h2>
        <div className="grid sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium mb-1" htmlFor="rr-code">Code <span className="text-red-500">*</span></label>
            <input id="rr-code" className="form-input w-full font-mono uppercase" value={form.code} onChange={set('code')} disabled={!isNew} placeholder="TECH-DEPTH" autoFocus={isNew} />
            {isNew ? <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">Letters, a dash, then letters or digits. It cannot be changed later.</div> : <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">The code cannot be changed; switch it off and add a new one instead.</div>}
            {err('code')}
          </div>
          <div>
            <label className="block text-sm font-medium mb-1" htmlFor="rr-group">Group <span className="text-red-500">*</span></label>
            <select id="rr-group" className="form-select w-full" value={form.group} onChange={set('group')}>
              <option value="">Choose a group…</option>
              {groups.map((g) => <option key={g}>{g}</option>)}
            </select>
            <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">Decides at which stages the reason is offered.</div>
            {err('group')}
          </div>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="rr-label">Reason <span className="text-red-500">*</span></label>
          <input id="rr-label" className="form-input w-full" maxLength={120} value={form.label} onChange={set('label')} placeholder="What a recruiter sees in the dropdown" autoFocus={!isNew} />
          {err('label')}
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="rr-pattern">Matching pattern</label>
          <textarea id="rr-pattern" className="form-textarea w-full font-mono text-xs" rows={2} value={form.pattern} onChange={set('pattern')} placeholder="e.g. counter-?offer|stayed with current employer" />
          <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">
            Used to code notes that arrive without a code: a case-insensitive regular expression, where <code>|</code> means “or”. Leave empty if the code should only be picked by hand.
          </div>
          {(livePatternError || errors.pattern) && <div className="text-xs mt-1 text-red-500">{errors.pattern || livePatternError}</div>}
          <div className="mt-2">
            <input className="form-input w-full text-sm" aria-label="Try the pattern on a note" value={sample} onChange={(e) => setSample(e.target.value)} placeholder="Try it: paste a rejection note" />
            {sample && !livePatternError && <div className={`text-xs mt-1 ${matches(form.pattern, sample) ? 'text-green-600' : 'text-gray-500 dark:text-gray-400'}`}>{matches(form.pattern, sample) ? '✓ This pattern matches the note.' : 'This pattern does not match the note.'}</div>}
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="form-checkbox" checked={form.is_active} onChange={(e) => setForm((f) => ({ ...f, is_active: e.target.checked }))} />
          Active <span className="text-xs text-gray-500 dark:text-gray-400">(inactive codes are not offered when rejecting and are not used to code notes)</span>
        </label>
        {errors.is_active && <div className="text-xs text-red-500">{errors.is_active}</div>}
        {submitError && <div className="text-sm text-red-500" role="alert">{submitError}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={saving || Boolean(livePatternError)} className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60">{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </div>
  );
}

function RejectionCodes() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [data, setData] = useState({ reasons: [], groups: [], uncoded: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(null);
  const [group, setGroup] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    try { setData(await api('?all=1')); setError(''); }
    catch (e) { setError(`Could not load rejection codes: ${e.message}. Is the middleware running (cd middleware && npm start)?`); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const act = async (key, fn, okMessage) => {
    setBusy(key);
    try { const r = await fn(); await load(); setError(''); setNotice(typeof okMessage === 'function' ? okMessage(r) : okMessage ?? ''); }
    catch (e) { setError(e.details ? Object.values(e.details).join('; ') : e.message); setNotice(''); }
    finally { setBusy(''); }
  };
  const toggle = (r) => act(r.code, () => api(`/${encodeURIComponent(r.code)}`, { method: 'PUT', body: JSON.stringify({ is_active: !r.is_active }) }));
  const move = (r, direction) => act(r.code, () => api(`/${encodeURIComponent(r.code)}/move`, { method: 'POST', body: JSON.stringify({ direction }) }));
  const recode = () => act('recode', () => api('/recode', { method: 'POST' }), (r) => `${r.coded} ${r.coded === 1 ? 'rejection' : 'rejections'} coded; ${r.uncoded} still without a code.`);

  const shown = useMemo(() => data.reasons.filter((r) => !group || r.group === group), [data.reasons, group]);
  // What a typed note would match. Patterns: every active code whose pattern matches, in order; the first is the one a note would get.
  // Names: codes whose code or reason contains what was typed, so a few words such as "counter" still find OFR-COUNTER.
  const found = useMemo(() => {
    const text = note.trim();
    if (!text) return null;
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const byPattern = data.reasons.filter((r) => r.is_active && matches(r.pattern, text));
    const byName = data.reasons.filter((r) => !byPattern.includes(r) && words.every((w) => `${r.code} ${r.label}`.toLowerCase().includes(w)));
    return { byPattern, byName };
  }, [note, data.reasons]);

  const th = 'px-4 py-3 text-left text-xs font-semibold uppercase text-gray-500 whitespace-nowrap';
  const td = 'px-4 py-3 text-sm text-gray-800 dark:text-gray-100 align-top';
  const arrow = 'px-1 text-gray-400 hover:text-gray-700 disabled:opacity-30 disabled:hover:text-gray-400';

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      <div className="relative flex flex-col flex-1 overflow-y-auto overflow-x-hidden">
        <Header sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
        <main className="grow">
          <div className="px-4 sm:px-6 lg:px-8 py-8 w-full max-w-9xl mx-auto">
            <div className="sm:flex sm:justify-between sm:items-start mb-6 gap-4">
              <div className="mb-4 sm:mb-0">
                <h1 className="text-2xl md:text-3xl text-gray-800 dark:text-gray-100 font-bold">Rejection Code &amp; Reasons</h1>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1 max-w-3xl">
                  Why a candidate is rejected or declines an offer. Recruiters pick one code when rejecting, and the dashboard and the agents report on these codes.
                  Codes are never deleted, because past rejections use them; switch one off instead.
                </p>
              </div>
              <button className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white shrink-0" onClick={() => setEditing({ ...EMPTY, group: '' })}>New code</button>
            </div>

            {error && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600" role="alert">{error}</div>}
            {notice && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-green-500/10 text-green-700 dark:text-green-400" role="status">{notice}</div>}

            <div className="grid lg:grid-cols-3 gap-4 mb-4">
              <div className="bg-white dark:bg-gray-800 shadow-xs rounded-xl p-4 lg:col-span-2">
                <label className="block text-sm font-medium mb-1" htmlFor="rr-note">Test a note</label>
                <input id="rr-note" className="form-input w-full" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Type a word (for example “counter”) or paste a rejection note" />
                {!found ? <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">Type a word or paste a note. Notes without a code get the first active code, in the order below, whose pattern matches.</div> : (
                  <div className="mt-2 space-y-2 text-sm" aria-live="polite">
                    {found.byPattern.length > 0 && (
                      <div>
                        <div className="text-xs text-gray-500 dark:text-gray-400">A note like this would be coded as</div>
                        <div><strong>{found.byPattern[0].code}</strong> · {found.byPattern[0].label}</div>
                        {found.byPattern.length > 1 && <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">Also matches: {found.byPattern.slice(1).map((r) => r.code).join(', ')} (lower in the order, so not used).</div>}
                      </div>
                    )}
                    {found.byName.length > 0 && (
                      <div>
                        <div className="text-xs text-gray-500 dark:text-gray-400">{found.byPattern.length ? 'Other codes whose name matches' : 'Codes whose name matches'}</div>
                        <ul>{found.byName.map((r) => <li key={r.code}><strong>{r.code}</strong> · {r.label}{r.is_active ? '' : ' (inactive)'}</li>)}</ul>
                      </div>
                    )}
                    {found.byPattern.length === 0 && (
                      <div className="text-amber-700 dark:text-amber-400">{found.byName.length ? 'No pattern matches this text, so a note like it would stay without a code.' : 'No code or pattern matches this text, so a note like it would stay without a code.'}</div>
                    )}
                  </div>
                )}
              </div>
              <div className="bg-white dark:bg-gray-800 shadow-xs rounded-xl p-4">
                <div className="text-sm font-medium">Rejections without a code</div>
                <div className="text-2xl font-bold text-gray-800 dark:text-gray-100">{data.uncoded}</div>
                <button className="btn-sm mt-1 border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300 disabled:opacity-60" disabled={busy === 'recode' || data.uncoded === 0} onClick={recode}>
                  {busy === 'recode' ? 'Coding…' : 'Code them with the patterns'}
                </button>
              </div>
            </div>

            <div className="flex items-center gap-2 mb-3 text-sm">
              <label htmlFor="rr-group-filter" className="text-gray-500 dark:text-gray-400">Group</label>
              <select id="rr-group-filter" className="form-select" value={group} onChange={(e) => setGroup(e.target.value)}>
                <option value="">All groups</option>
                {data.groups.map((g) => <option key={g}>{g}</option>)}
              </select>
              {group && <span className="text-xs text-gray-500 dark:text-gray-400">Reordering is off while a group is selected.</span>}
            </div>

            <div className="bg-white dark:bg-gray-800 shadow-xs rounded-xl overflow-x-auto">
              <table className="table-auto w-full">
                <thead className="border-b border-gray-100 dark:border-gray-700/60">
                  <tr><th className={th}>Order</th><th className={th}>Code</th><th className={th}>Reason</th><th className={th}>Group</th><th className={th}>Used</th><th className={th}>Status</th><th className={th}>Actions</th></tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700/60">
                  {shown.map((r) => {
                    const i = data.reasons.indexOf(r);
                    return (
                      <tr key={r.code} className={r.is_active ? '' : 'opacity-60'}>
                        <td className={`${td} whitespace-nowrap`}>
                          <button className={arrow} aria-label={`Move ${r.code} up`} disabled={Boolean(group) || i === 0 || busy === r.code} onClick={() => move(r, 'up')}>▲</button>
                          <button className={arrow} aria-label={`Move ${r.code} down`} disabled={Boolean(group) || i === data.reasons.length - 1 || busy === r.code} onClick={() => move(r, 'down')}>▼</button>
                        </td>
                        <td className={`${td} font-mono text-xs whitespace-nowrap`}>{r.code}</td>
                        <td className={td}>{r.label}{r.pattern ? null : <div className="text-xs text-gray-500 dark:text-gray-400">Picked by hand only (no pattern)</div>}</td>
                        <td className={td}><span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${GROUP_STYLES[r.group] ?? GROUP_STYLES.Other}`}>{r.group}</span></td>
                        <td className={`${td} whitespace-nowrap`}>{r.uses.toLocaleString()}</td>
                        <td className={td}><span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${r.is_active ? 'bg-green-500/15 text-green-700 dark:text-green-400' : 'bg-gray-500/15 text-gray-600 dark:text-gray-300'}`}>{r.is_active ? 'Active' : 'Inactive'}</span></td>
                        <td className={`${td} whitespace-nowrap`}>
                          <button className="btn-sm border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300 mr-2" onClick={() => setEditing(r)}>Edit</button>
                          <button className="btn-sm border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300 disabled:opacity-60" disabled={busy === r.code} onClick={() => toggle(r)}>{r.is_active ? 'Switch off' : 'Switch on'}</button>
                        </td>
                      </tr>
                    );
                  })}
                  {!loading && shown.length === 0 && <tr><td className="px-4 py-8 text-sm text-center text-gray-500" colSpan={7}>No rejection codes{group ? ' in this group' : ''}.</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="text-xs mt-2 text-gray-500 dark:text-gray-400">“Used” counts the rejections that carry the code. The order is the matching order for notes without a code: the first match wins, so put the most specific reasons first.</div>
          </div>
        </main>
      </div>
      {editing && <ReasonForm initial={editing} groups={data.groups} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setNotice(''); load(); }} />}
    </div>
  );
}

export default RejectionCodes;
