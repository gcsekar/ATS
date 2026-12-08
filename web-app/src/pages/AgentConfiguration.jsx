import React, { useState, useEffect, useCallback } from 'react';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import { usd } from './LlmPricing';

async function api(path = '', options) {
  const res = await fetch(`/api/agent-config${path}`, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.details = data?.details;
    throw err;
  }
  return data;
}

const label = (m) => `${m.provider} · ${m.model}`;

// Cost per 1M tokens of the selected model.
function Cost({ model }) {
  if (!model) return <span className="text-gray-400">—</span>;
  return (
    <div className="text-xs leading-5 whitespace-nowrap">
      <div>Input <span className="font-medium">{usd(model.input_cost)}</span> · Cached <span className="font-medium">{usd(model.cached_input_cost)}</span></div>
      <div>Output <span className="font-medium">{usd(model.output_cost)}</span></div>
    </div>
  );
}


// Popup to manage the prompt versions of one agent (KAN-30).
function PromptsModal({ agent, onClose }) {
  const [list, setList] = useState([]);
  const [selId, setSelId] = useState(null);
  const [draft, setDraft] = useState({ name: '', prompt: '' });
  const [newName, setNewName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const path = `/${agent.agent}/prompts`;
  const sel = list.find((p) => p.id === selId);

  const pick = (p) => { setSelId(p.id); setDraft({ name: p.name, prompt: p.prompt }); };
  const load = useCallback(async (keep) => {
    try {
      const l = await api(path);
      setList(l);
      const p = l.find((x) => x.id === keep) || l.find((x) => x.is_default) || l[0];
      if (p) { setSelId(p.id); setDraft({ name: p.name, prompt: p.prompt }); }
      setError('');
    } catch (e) { setError(e.message); }
  }, [path]);
  useEffect(() => { load(); }, [load]);

  const act = async (fn, keep) => {
    setBusy(true);
    try { await fn(); await load(keep); } catch (e) { setError(e.details ? Object.values(e.details).join('; ') : e.message); } finally { setBusy(false); }
  };
  const copyAndSelect = async () => {
    setBusy(true);
    try {
      const c = await api(path, { method: 'POST', body: JSON.stringify({ name: newName, copy_from: selId }) });
      setNewName('');
      await load(c.id);
    } catch (e) { setError(e.details ? Object.values(e.details).join('; ') : e.message); } finally { setBusy(false); }
  };
  const save = () => act(() => api(`${path}/${sel.id}`, { method: 'PUT', body: JSON.stringify(draft) }), sel?.id);
  const makeDefault = () => act(() => api(`${path}/${sel.id}`, { method: 'PUT', body: JSON.stringify({ is_default: true }) }), sel?.id);
  const remove = () => { if (window.confirm(`Delete the prompt "${sel.name}"?`)) act(() => api(`${path}/${sel.id}`, { method: 'DELETE' }), undefined); };
  const dirty = sel && !sel.is_base && (draft.name !== sel.name || draft.prompt !== sel.prompt);
  const btn = 'btn-sm border-gray-200 dark:border-gray-700/60 hover:border-gray-300 text-gray-800 dark:text-gray-300 disabled:opacity-50';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label={`Prompts for ${agent.agent}`}>
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-5xl max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100 dark:border-gray-700/60">
          <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">Prompts · {agent.agent}</h2>
          <button className="text-gray-400 hover:text-gray-500 text-xl leading-none" onClick={onClose} aria-label="Close">×</button>
        </div>
        {error && <div className="mx-5 mt-4 px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600" role="alert">{error}</div>}
        <div className="flex flex-1 min-h-0 flex-col md:flex-row">
          <div className="md:w-72 shrink-0 border-b md:border-b-0 md:border-r border-gray-100 dark:border-gray-700/60 p-4 overflow-y-auto">
            <ul className="space-y-1">
              {list.map((p) => (
                <li key={p.id}>
                  <button className={`w-full text-left px-3 py-2 rounded-lg text-sm ${p.id === selId ? 'bg-violet-500/10 text-violet-600' : 'hover:bg-gray-100 dark:hover:bg-gray-700/30 text-gray-800 dark:text-gray-100'}`} onClick={() => pick(p)}>
                    <div className="font-medium">{p.name}</div>
                    <div className="text-xs text-gray-500 dark:text-gray-400">{[p.is_base && 'Base', p.is_default && 'Default'].filter(Boolean).join(' · ') || 'Copy'}</div>
                  </button>
                </li>
              ))}
            </ul>
            <div className="mt-4">
              <label className="text-xs font-semibold uppercase text-gray-500" htmlFor="new-prompt-name">Copy selected as</label>
              <input id="new-prompt-name" className="form-input w-full mt-1" placeholder="New prompt name" maxLength={80} value={newName} onChange={(e) => setNewName(e.target.value)} />
              <button className={`${btn} mt-2 w-full`} disabled={busy || !newName.trim() || !sel} onClick={copyAndSelect}>Copy</button>
            </div>
          </div>
          <div className="flex-1 min-w-0 p-5 flex flex-col gap-3 overflow-y-auto">
            {sel && (
              <>
                <input className="form-input w-full" aria-label="Prompt name" disabled={sel.is_base} maxLength={80} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                <textarea className="form-textarea w-full font-mono text-xs min-h-[22rem] grow" aria-label="Prompt text" readOnly={sel.is_base} value={draft.prompt} onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} />
                {sel.is_base && <div className="text-xs text-gray-500 dark:text-gray-400">The base prompt cannot be edited or deleted. Copy it to make a version you can change.</div>}
                {!sel.prompt.trim() && <div className="text-xs text-gray-500 dark:text-gray-400">This agent is not built yet, so its base prompt is empty.</div>}
                <div className="flex flex-wrap gap-2 justify-end">
                  {!sel.is_base && <button className={`${btn} text-red-600`} disabled={busy} onClick={remove}>Delete</button>}
                  {!sel.is_base && <button className={btn} disabled={busy || !dirty || !draft.prompt.trim()} onClick={save}>Save changes</button>}
                  <button className={btn} disabled={busy || sel.is_default || dirty} onClick={makeDefault}>{sel.is_default ? 'Default prompt' : 'Set as default'}</button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function AgentConfiguration() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [data, setData] = useState({ agents: [], models: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState('');
  const [promptsFor, setPromptsFor] = useState(null);
  const [savingTrace, setSavingTrace] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api());
      setError('');
    } catch (e) {
      setError(`Could not load agents: ${e.message}. Is the middleware running (cd middleware && npm start)?`);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const change = async (a, key, value) => {
    const next = { execution_model_id: a.execution_model_id, validation_model_id: a.validation_model_id, [key]: value === '' ? null : Number(value) };
    setSaving(a.agent);
    try {
      const saved = await api(`/${a.agent}`, { method: 'PUT', body: JSON.stringify(next) });
      setData((d) => ({ ...d, agents: d.agents.map((x) => (x.agent === a.agent ? saved : x)) }));
      setError('');
    } catch (e) {
      setError(e.details ? Object.values(e.details).join('; ') : e.message);
    } finally {
      setSaving('');
    }
  };

  const changeTrace = async (trace_mode) => {
    setSavingTrace(true);
    try {
      const settings = await api('/settings', { method: 'PUT', body: JSON.stringify({ trace_mode }) });
      setData((d) => ({ ...d, settings }));
      setError('');
    } catch (e) {
      setError(e.details ? Object.values(e.details).join('; ') : e.message);
    } finally {
      setSavingTrace(false);
    }
  };

  const byId = new Map(data.models.map((m) => [m.id, m]));
  const th = 'px-4 py-3 text-left text-xs font-semibold uppercase text-gray-500 whitespace-nowrap';
  const td = 'px-4 py-3 text-sm text-gray-800 dark:text-gray-100 align-top';
  const select = (a, key) => (
    <select className="form-select w-56" aria-label={`${key === 'execution_model_id' ? 'Execution' : 'Validation'} LLM for ${a.agent}`} disabled={saving === a.agent}
      value={a[key] ?? ''} onChange={(e) => change(a, key, e.target.value)}>
      <option value="">{a.kind === 'orchestrator' ? 'Default (medium tier)' : 'Default (tier)'}</option>
      {data.models.map((m) => <option key={m.id} value={m.id}>{label(m)}</option>)}
    </select>
  );

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      <div className="relative flex flex-col flex-1 overflow-y-auto overflow-x-hidden">
        <Header sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
        <main className="grow">
          <div className="px-4 sm:px-6 lg:px-8 py-8 w-full max-w-9xl mx-auto">
            <div className="mb-6">
              <h1 className="text-2xl md:text-3xl text-gray-800 dark:text-gray-100 font-bold">Agent Configuration</h1>
              <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Choose the models each agent runs on. Changes save immediately and apply to the next agent run. Costs come from LLM Pricing, per 1M tokens.</p>
            </div>
            {error && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600" role="alert">{error}</div>}
            <div className="bg-white dark:bg-gray-800 shadow-xs rounded-xl p-5 mb-6">
              <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">LangSmith traces</h2>
              <p className="text-sm text-gray-500 dark:text-gray-400 mt-1 mb-3">
                Applies only when <code>LANGSMITH_TRACING=true</code> is set in <code>agents/.env</code>. Saved here and used from the next agent run.
              </p>
              <div role="radiogroup" aria-label="LangSmith trace size" className="space-y-2">
                {[['full', 'Full traces', 'Everything is sent: complete prompts, candidate data and history. One run can be close to a megabyte, which may time out on a slow connection.'],
                  ['compact', 'Smaller traces', 'Steps, models, token usage, timings and errors are kept, but text longer than 1,000 characters and lists longer than 5 items are shortened. Use this on slow or unreliable connections.']].map(([value, title, desc]) => (
                  <label key={value} className="flex items-start gap-3 cursor-pointer">
                    <input type="radio" name="trace_mode" className="form-radio mt-1" value={value} checked={(data.settings?.trace_mode ?? 'full') === value} disabled={savingTrace} onChange={() => changeTrace(value)} />
                    <span><span className="font-medium text-gray-800 dark:text-gray-100">{title}</span><span className="block text-xs text-gray-500 dark:text-gray-400">{desc}</span></span>
                  </label>
                ))}
              </div>
            </div>
            <div className="bg-white dark:bg-gray-800 shadow-xs rounded-xl overflow-x-auto">
              <table className="table-auto w-full">
                <thead className="border-b border-gray-100 dark:border-gray-700/60">
                  <tr>
                    <th className={th}>Agent name</th><th className={th}>Execution LLM</th><th className={th}>Execution cost / 1M tokens</th>
                    <th className={th}>Validation LLM</th><th className={th}>Validation cost / 1M tokens</th><th className={th}>Prompts</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700/60">
                  {data.agents.map((a) => (
                    <tr key={a.agent}>
                      <td className={td}>
                        <div className="font-medium">{a.agent}{a.kind === 'orchestrator' && <span className="ml-2 align-middle rounded-full px-2 py-0.5 text-xs font-semibold bg-violet-500/15 text-violet-600">Orchestrator</span>}</div>
                        {a.description && <div className="text-xs text-gray-500 dark:text-gray-400 max-w-xs">{a.description}</div>}
                      </td>
                      <td className={td}>{a.kind === 'orchestrator' ? <span className="text-xs text-gray-500 dark:text-gray-400">Not used</span> : select(a, 'execution_model_id')}</td>
                      <td className={td}>{a.kind === 'orchestrator' ? <span className="text-gray-400">—</span> : <Cost model={byId.get(a.execution_model_id)} />}</td>
                      <td className={td}>{select(a, 'validation_model_id')}</td>
                      <td className={td}><Cost model={byId.get(a.validation_model_id)} /></td>
                      <td className={td}><button className="btn-sm border-gray-200 dark:border-gray-700/60 hover:border-gray-300 text-gray-800 dark:text-gray-300" onClick={() => setPromptsFor(a)}>Prompts</button></td>
                    </tr>
                  ))}
                  {!loading && data.agents.length === 0 && <tr><td className="px-4 py-8 text-sm text-center text-gray-500" colSpan={6}>No agents found in the agents folder.</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="text-xs mt-2 text-gray-500 dark:text-gray-400">“Default (tier)” uses the agent's model tier (small / medium / large). Leave Validation empty to skip validation. The Orchestrator has no execution LLM: its validation LLM judges the consolidated output of every run (Dashboard → Run Analysis), and falls back to the medium tier when empty.</div>
          </div>
        </main>
      </div>
      {promptsFor && <PromptsModal agent={promptsFor} onClose={() => setPromptsFor(null)} />}
    </div>
  );
}

export default AgentConfiguration;
