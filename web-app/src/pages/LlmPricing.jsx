import React, { useState, useEffect, useCallback } from 'react';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import useCloseOnEscape from '../utils/useCloseOnEscape';

const EMPTY = { provider: 'Anthropic', model: '', model_id: '', input_cost: '', cached_input_cost: '', output_cost: '', default_tier: '' };
const TIER_LABEL = { small: 'Small', medium: 'Medium', large: 'Large' };
// $2.00, $0.01; keeps extra precision when a price needs it ($0.0125).
export const usd = (n) => {
  if (n == null) return '—';
  const v = Number(n);
  return `$${Math.round(v * 100) / 100 === v ? v.toFixed(2) : String(Number(v.toFixed(4)))}`;
};

async function api(path = '', options) {
  const res = await fetch(`/api/llm-pricing${path}`, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.details = data?.details;
    throw err;
  }
  return data;
}

function ModelForm({ initial, providers, tiers, models, onClose, onSaved }) {
  const [form, setForm] = useState(initial);
  const [errors, setErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [saving, setSaving] = useState(false);
  useCloseOnEscape(onClose);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    setSubmitError('');
    const body = { ...form, default_tier: form.default_tier || null, model_id: form.model_id.trim() || form.model.trim(), input_cost: Number(form.input_cost), cached_input_cost: Number(form.cached_input_cost), output_cost: Number(form.output_cost) };
    for (const k of ['input_cost', 'cached_input_cost', 'output_cost']) if (String(form[k]).trim() === '') body[k] = null;
    try {
      await api(initial.id ? `/${initial.id}` : '', { method: initial.id ? 'PUT' : 'POST', body: JSON.stringify(body) });
      onSaved();
    } catch (err) {
      setErrors(err.details || {});
      setSubmitError(err.details ? '' : err.message);
    } finally {
      setSaving(false);
    }
  };

  const err = (k) => errors[k] && <div className="text-xs mt-1 text-red-500">{errors[k]}</div>;
  const cost = (k, label) => (
    <div>
      <label className="block text-sm font-medium mb-1" htmlFor={`m-${k}`}>{label}</label>
      <input id={`m-${k}`} type="number" min="0" step="any" className="form-input w-full" value={form[k]} onChange={set(k)} placeholder="0.00" />
      {err(k)}
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label={initial.id ? 'Edit model pricing' : 'New model'}>
      <form onSubmit={submit} className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-lg max-h-full overflow-y-auto p-6 space-y-4">
        <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">{initial.id ? 'Edit model pricing' : 'New model'}</h2>
        <div className="grid sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium mb-1" htmlFor="m-provider">Provider</label>
            <select id="m-provider" className="form-select w-full" value={form.provider} onChange={set('provider')}>
              {providers.map((p) => <option key={p}>{p}</option>)}
            </select>
            {err('provider')}
          </div>
          <div>
            <label className="block text-sm font-medium mb-1" htmlFor="m-model">Model</label>
            <input id="m-model" className="form-input w-full" value={form.model} onChange={set('model')} placeholder="e.g. Claude Sonnet 5.5" autoFocus />
            {err('model')}
          </div>
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="m-model_id">API model ID</label>
          <input id="m-model_id" className="form-input w-full" value={form.model_id} onChange={set('model_id')} placeholder="Defaults to the model name, e.g. claude-sonnet-5-5" />
          <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">The id sent to the provider's API when an agent uses this model.</div>
          {err('model_id')}
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="m-default_tier">Default model for tier</label>
          <select id="m-default_tier" className="form-select w-full" value={form.default_tier || ''} onChange={set('default_tier')}>
            <option value="">None</option>
            {tiers.map((t) => <option key={t} value={t}>{TIER_LABEL[t]}</option>)}
          </select>
          <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">
            Agents that have no model chosen under Configuration use their tier's default model.
            {form.default_tier && models.find((m) => m.default_tier === form.default_tier && m.id !== initial.id) && (
              <span className="text-amber-600"> This replaces {models.find((m) => m.default_tier === form.default_tier && m.id !== initial.id).model} as the {TIER_LABEL[form.default_tier]} default.</span>
            )}
          </div>
          {err('default_tier')}
        </div>
        <div className="grid sm:grid-cols-3 gap-4">
          {cost('input_cost', 'Input cost')}
          {cost('cached_input_cost', 'Cached input')}
          {cost('output_cost', 'Output cost')}
        </div>
        <div className="text-xs text-gray-500 dark:text-gray-400">All costs are in USD per 1M tokens.</div>
        {submitError && <div className="text-sm text-red-500" role="alert">{submitError}</div>}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={saving} className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60">{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </div>
  );
}

function LlmPricing() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [models, setModels] = useState([]);
  const [providers, setProviders] = useState([]);
  const [tiers, setTiers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);

  const load = useCallback(async () => {
    try {
      const d = await api();
      setModels(d.models);
      setProviders(d.providers);
      setTiers(d.tiers);
      setError('');
    } catch (e) {
      setError(`Could not load models: ${e.message}. Is the middleware running (cd middleware && npm start)?`);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const remove = async (m) => {
    if (!window.confirm(`Delete ${m.provider} ${m.model}?`)) return;
    try { await api(`/${m.id}`, { method: 'DELETE' }); load(); } catch (e) { setError(e.details?.model || e.message); }
  };

  const th = 'px-4 py-3 text-left text-xs font-semibold uppercase text-gray-500 whitespace-nowrap';
  const td = 'px-4 py-3 text-sm text-gray-800 dark:text-gray-100 whitespace-nowrap';

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      <div className="relative flex flex-col flex-1 overflow-y-auto overflow-x-hidden">
        <Header sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
        <main className="grow">
          <div className="px-4 sm:px-6 lg:px-8 py-8 w-full max-w-9xl mx-auto">
            <div className="sm:flex sm:justify-between sm:items-center mb-6">
              <div>
                <h1 className="text-2xl md:text-3xl text-gray-800 dark:text-gray-100 font-bold">LLM Pricing</h1>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Price of each model in USD per 1M tokens. Agents use these to estimate the cost of every insight.</p>
              </div>
              <button className="btn mt-4 sm:mt-0 bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white" onClick={() => setEditing(EMPTY)}>+ New model</button>
            </div>
            {error && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600" role="alert">{error}</div>}
            <div className="bg-white dark:bg-gray-800 shadow-xs rounded-xl overflow-x-auto">
              <table className="table-auto w-full">
                <thead className="border-b border-gray-100 dark:border-gray-700/60">
                  <tr>
                    <th className={th}>Provider</th><th className={th}>Model</th><th className={th}>API model ID</th><th className={th}>Tier default</th>
                    <th className={th}>Input cost</th><th className={th}>Cached input</th><th className={th}>Output cost</th><th className={th}></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700/60">
                  {models.map((m) => (
                    <tr key={m.id}>
                      <td className={td}>{m.provider}</td>
                      <td className={`${td} font-medium`}>{m.model}</td>
                      <td className={`${td} text-gray-500`}>{m.model_id}</td>
                      <td className={td}>{m.default_tier ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-violet-500/15 text-violet-600">{TIER_LABEL[m.default_tier]}</span> : <span className="text-gray-400">—</span>}</td>
                      <td className={td}>{usd(m.input_cost)}</td>
                      <td className={td}>{usd(m.cached_input_cost)}</td>
                      <td className={td}>{usd(m.output_cost)}</td>
                      <td className={`${td} text-right space-x-3`}>
                        <button className="text-violet-500 hover:text-violet-600 font-medium" onClick={() => setEditing({ ...m, input_cost: String(m.input_cost), cached_input_cost: String(m.cached_input_cost), output_cost: String(m.output_cost) })}>Edit</button>
                        <button className="text-red-500 hover:text-red-600 font-medium" onClick={() => remove(m)}>Delete</button>
                      </td>
                    </tr>
                  ))}
                  {!loading && models.length === 0 && <tr><td className="px-4 py-8 text-sm text-center text-gray-500" colSpan={8}>No models yet.</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="text-xs mt-2 text-gray-500 dark:text-gray-400">Costs per 1M tokens, in USD. Each tier (Small, Medium, Large) has at most one default model.</div>
          </div>
        </main>
      </div>
      {editing && <ModelForm initial={editing} providers={providers} tiers={tiers} models={models} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </div>
  );
}

export default LlmPricing;
