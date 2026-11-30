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

function AgentConfiguration() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [data, setData] = useState({ agents: [], models: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState('');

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

  const byId = new Map(data.models.map((m) => [m.id, m]));
  const th = 'px-4 py-3 text-left text-xs font-semibold uppercase text-gray-500 whitespace-nowrap';
  const td = 'px-4 py-3 text-sm text-gray-800 dark:text-gray-100 align-top';
  const select = (a, key) => (
    <select className="form-select w-56" aria-label={`${key === 'execution_model_id' ? 'Execution' : 'Validation'} LLM for ${a.agent}`} disabled={saving === a.agent}
      value={a[key] ?? ''} onChange={(e) => change(a, key, e.target.value)}>
      <option value="">Default (tier)</option>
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
            <div className="bg-white dark:bg-gray-800 shadow-xs rounded-xl overflow-x-auto">
              <table className="table-auto w-full">
                <thead className="border-b border-gray-100 dark:border-gray-700/60">
                  <tr>
                    <th className={th}>Agent name</th><th className={th}>Execution LLM</th><th className={th}>Execution cost / 1M tokens</th>
                    <th className={th}>Validation LLM</th><th className={th}>Validation cost / 1M tokens</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700/60">
                  {data.agents.map((a) => (
                    <tr key={a.agent}>
                      <td className={td}>
                        <div className="font-medium">{a.agent}</div>
                        {a.description && <div className="text-xs text-gray-500 dark:text-gray-400 max-w-xs">{a.description}</div>}
                      </td>
                      <td className={td}>{select(a, 'execution_model_id')}</td>
                      <td className={td}><Cost model={byId.get(a.execution_model_id)} /></td>
                      <td className={td}>{select(a, 'validation_model_id')}</td>
                      <td className={td}><Cost model={byId.get(a.validation_model_id)} /></td>
                    </tr>
                  ))}
                  {!loading && data.agents.length === 0 && <tr><td className="px-4 py-8 text-sm text-center text-gray-500" colSpan={5}>No agents found in the agents folder.</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="text-xs mt-2 text-gray-500 dark:text-gray-400">“Default (tier)” uses the agent's model tier (small / medium / large). Leave Validation empty to skip validation.</div>
          </div>
        </main>
      </div>
    </div>
  );
}

export default AgentConfiguration;
