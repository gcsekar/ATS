import React, { useState, useEffect, useCallback } from 'react';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import useCloseOnEscape from '../utils/useCloseOnEscape';

const FAMILY_STYLES = {
  'Engineering': 'bg-sky-500/15 text-sky-600',
  'Non-Engineering': 'bg-amber-500/15 text-amber-600',
  'Both': 'bg-emerald-500/15 text-emerald-600',
};

const EMPTY = { name: '', category: '', role_family: '', levels: [], description: '' };
const shortLevel = (l) => l.split(' (')[0];

async function api(path = '', options) {
  const res = await fetch(`/api/sourcing-channels${path}`, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.details = data?.details;
    throw err;
  }
  return data;
}

function ChannelForm({ initial, options, onClose, onSaved }) {
  const [form, setForm] = useState(initial);
  const [errors, setErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [saving, setSaving] = useState(false);
  useCloseOnEscape(onClose);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const allLevels = options.levels.map((l) => l.value);
  const toggleLevel = (v) => setForm((f) => ({ ...f, levels: f.levels.includes(v) ? f.levels.filter((x) => x !== v) : [...f.levels, v] }));
  const allSelected = form.levels.length === allLevels.length;

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    setSubmitError('');
    try {
      await api(initial.id ? `/${initial.id}` : '', { method: initial.id ? 'PUT' : 'POST', body: JSON.stringify(form) });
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label={initial.id ? 'Edit sourcing channel' : 'New sourcing channel'}>
      <form onSubmit={submit} className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-xl max-h-full overflow-y-auto p-6 space-y-4">
        <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">{initial.id ? 'Edit sourcing channel' : 'New sourcing channel'}</h2>

        <div>
          <label className="block text-sm font-medium mb-1">Channel name</label>
          <input className="form-input w-full" value={form.name} maxLength={100} onChange={set('name')} placeholder="e.g. LinkedIn Recruiter" autoFocus />
          {err('name')}
        </div>

        <div className="grid sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium mb-1">Category</label>
            <select className="form-select w-full" value={form.category} onChange={set('category')}>
              <option value="">Select…</option>
              {options.categories.map((c) => <option key={c}>{c}</option>)}
            </select>
            {err('category')}
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Roles sourced</label>
            <select className="form-select w-full" value={form.role_family} onChange={set('role_family')}>
              <option value="">Select…</option>
              {options.role_families.map((r) => <option key={r} value={r}>{r === 'Both' ? 'Both (Engineering & Non-Engineering)' : r}</option>)}
            </select>
            {err('role_family')}
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="block text-sm font-medium">Suitable levels</label>
            <button type="button" className="text-xs text-violet-600 hover:text-violet-700" onClick={() => setForm((f) => ({ ...f, levels: allSelected ? [] : allLevels }))}>
              {allSelected ? 'Clear all' : 'Select all'}
            </button>
          </div>
          <div className="space-y-1">
            {options.levels.map((l) => (
              <label key={l.value} className="flex items-center text-sm">
                <input type="checkbox" className="form-checkbox" checked={form.levels.includes(l.value)} onChange={() => toggleLevel(l.value)} />
                <span className="ml-2">{l.value}</span>
              </label>
            ))}
          </div>
          {err('levels')}
        </div>

        <div>
          <label className="block text-sm font-medium mb-1">Description <span className="text-gray-400 font-normal">(optional)</span></label>
          <textarea className="form-textarea w-full" rows={3} value={form.description} onChange={set('description')} />
          {err('description')}
        </div>

        {submitError && <div className="text-sm text-red-500">{submitError}</div>}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={saving} className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60">
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
}

function SourcingChannels() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [channels, setChannels] = useState([]);
  const [options, setOptions] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null); // channel object (or EMPTY) being edited
  const [filter, setFilter] = useState('All');

  const load = useCallback(async () => {
    try {
      const d = await api();
      setChannels(d.channels);
      setOptions(d.options);
      setError('');
    } catch (e) {
      setError(`Could not load sourcing channels: ${e.message}. Is the middleware running (cd middleware && npm start)?`);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const remove = async (c) => {
    if (!window.confirm(`Delete sourcing channel "${c.name}"?`)) return;
    try { await api(`/${c.id}`, { method: 'DELETE' }); load(); } catch (e) { setError(e.message); }
  };

  const shown = channels.filter((c) => filter === 'All' || c.role_family === filter || c.role_family === 'Both');
  const th = 'px-4 py-3 text-left text-xs font-semibold uppercase text-gray-500 whitespace-nowrap';
  const td = 'px-4 py-3 text-sm text-gray-800 dark:text-gray-100 align-top';

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      <div className="relative flex flex-col flex-1 overflow-y-auto overflow-x-hidden">
        <Header sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
        <main className="grow">
          <div className="px-4 sm:px-6 lg:px-8 py-8 w-full max-w-9xl mx-auto">
            <div className="sm:flex sm:justify-between sm:items-center mb-6">
              <div>
                <h1 className="text-2xl md:text-3xl text-gray-800 dark:text-gray-100 font-bold">Sourcing Channels</h1>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Record which roles can be sourced from where, and which levels each channel suits.</p>
              </div>
              <button className="btn mt-4 sm:mt-0 bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60" disabled={!options} onClick={() => setEditing(EMPTY)}>
                + New channel
              </button>
            </div>

            <div className="flex items-center gap-2 mb-4" role="group" aria-label="Filter by roles">
              {['All', 'Engineering', 'Non-Engineering'].map((f) => (
                <button key={f} onClick={() => setFilter(f)} aria-pressed={filter === f}
                  className={`px-3 py-1 rounded-full text-xs font-medium border ${filter === f ? 'bg-gray-900 text-gray-100 border-gray-900 dark:bg-gray-100 dark:text-gray-800' : 'border-gray-200 dark:border-gray-700/60 text-gray-600 dark:text-gray-300'}`}>
                  {f}
                </button>
              ))}
              {filter !== 'All' && <span className="text-xs text-gray-500">Includes channels marked Both</span>}
            </div>

            {error && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600" role="alert">{error}</div>}

            <div className="bg-white dark:bg-gray-800 shadow-xs rounded-xl overflow-x-auto">
              <table className="table-auto w-full">
                <thead className="border-b border-gray-100 dark:border-gray-700/60">
                  <tr>
                    <th className={th}>Channel</th>
                    <th className={th}>Category</th>
                    <th className={th}>Roles sourced</th>
                    <th className={th}>Suitable levels</th>
                    <th className={th}></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700/60">
                  {loading && <tr><td className={td} colSpan={5}>Loading…</td></tr>}
                  {!loading && shown.length === 0 && !error && <tr><td className={`${td} text-center py-10`} colSpan={5}>No sourcing channels{filter !== 'All' ? ` for ${filter}` : ''}.</td></tr>}
                  {shown.map((c) => (
                    <tr key={c.id}>
                      <td className={`${td} max-w-xs`}>
                        <div className="font-medium">{c.name}</div>
                        {c.description && <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{c.description}</div>}
                      </td>
                      <td className={`${td} whitespace-nowrap`}>{c.category}</td>
                      <td className={td}>
                        <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ${FAMILY_STYLES[c.role_family]}`}>{c.role_family}</span>
                      </td>
                      <td className={td}>
                        <div className="flex flex-wrap gap-1">
                          {c.levels.length === options?.levels.length
                            ? <span className="text-xs text-gray-500">All levels</span>
                            : c.levels.map((l) => <span key={l} className="px-2 py-0.5 rounded-md text-xs bg-gray-100 dark:bg-gray-700/60 whitespace-nowrap">{shortLevel(l)}</span>)}
                        </div>
                      </td>
                      <td className={`${td} whitespace-nowrap text-right space-x-3`}>
                        <button className="text-violet-600 hover:text-violet-700 font-medium" onClick={() => setEditing(c)}>Edit</button>
                        <button className="text-red-500 hover:text-red-600 font-medium" onClick={() => remove(c)}>Delete</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </main>
      </div>

      {editing && options && (
        <ChannelForm initial={editing} options={options} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />
      )}
    </div>
  );
}

export default SourcingChannels;
