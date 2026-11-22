import React, { useState, useEffect } from 'react';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';

let keySeq = 0;
const newKey = () => `k${++keySeq}`;
const blank = () => ({ key: newKey(), name: '', sla_days: '' });

async function api(options) {
  const res = await fetch('/api/sla-targets', { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.details = data?.details;
    throw err;
  }
  return data;
}

const fromApi = ({ steps }) =>
  steps.map((s) => ({
    key: newKey(), name: s.name, sla_days: String(s.sla_days),
    substeps: s.substeps.map((c) => ({ key: newKey(), name: c.name, sla_days: String(c.sla_days) })),
  }));

const toApi = (steps) =>
  steps.map((s) => ({
    name: s.name.trim(), sla_days: Number(s.sla_days),
    substeps: s.substeps.map((c) => ({ name: c.name.trim(), sla_days: Number(c.sla_days) })),
  }));

// Client-side check mirroring the API rules; returns an error message or ''.
function validate(steps) {
  const bad = (x) => !x.name.trim() || !Number.isInteger(Number(x.sla_days)) || Number(x.sla_days) <= 0 || x.sla_days === '';
  if (steps.some((s) => bad(s) || s.substeps.some(bad))) return 'Every step and sub-step needs a name and a whole number of SLA days greater than 0.';
  return '';
}

const move = (list, i, d) => {
  const j = i + d;
  if (j < 0 || j >= list.length) return list;
  const next = [...list];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
};

function Arrow() {
  return (
    <svg className="shrink-0 text-gray-400" width="28" height="12" viewBox="0 0 28 12" aria-hidden="true">
      <path d="M0 6h24M19 1l6 5-6 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function Node({ step, sub }) {
  return (
    <div className={`rounded-lg border px-3 py-2 text-center min-w-28 ${sub ? 'border-sky-500/40 bg-sky-500/10' : 'border-violet-500/40 bg-violet-500/10'}`}>
      <div className="text-sm font-medium text-gray-800 dark:text-gray-100">{step.name.trim() || 'Untitled'}</div>
      <div className="text-xs text-gray-500 dark:text-gray-400">{step.sla_days || '?'} {Number(step.sla_days) === 1 ? 'day' : 'days'}</div>
    </div>
  );
}

// Flowchart terminator (rounded pill) for the start and end of the flow.
function Terminal({ label, compact }) {
  const pill = (
    <div className="rounded-full border border-gray-400 dark:border-gray-500 bg-gray-100 dark:bg-gray-700/50 px-4 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-200">{label}</div>
  );
  return compact ? pill : <div className="h-12 flex items-center">{pill}</div>;
}

function ArrowDown() {
  return (
    <svg className="shrink-0 text-gray-400" width="12" height="20" viewBox="0 0 12 20" aria-hidden="true">
      <path d="M6 0v16M1 11l5 6 5-6" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

const ArrowCell = () => <div className="h-12 flex items-center px-1"><Arrow /></div>;

// Main steps flow left to right; sub-steps diverge below their parent as parallel branches.
function FlowDiagram({ steps }) {
  if (steps.length === 0) return <p className="text-sm text-gray-500 dark:text-gray-400">Add a step to see the sourcing flow.</p>;
  const total = steps.reduce((n, s) => n + (Number(s.sla_days) || 0), 0);
  return (
    <div>
      <div className="overflow-x-auto pb-2">
        <div className="flex items-start w-max" role="img" aria-label={`Sourcing flow: Start, ${steps.map((s) => s.name || 'Untitled').join(', then ')}, End`}>
          <Terminal label="Start" />
          <ArrowCell />
          {steps.map((s, i) => (
            <React.Fragment key={s.key}>
              {i > 0 && <ArrowCell />}
              <div className="flex flex-col items-center">
                <Node step={s} />
                {s.substeps.length > 0 && (
                  <div className="flex flex-col items-center">
                    {s.substeps.map((c) => (
                      <React.Fragment key={c.key}>
                        <ArrowDown />
                        <Node step={c} sub />
                      </React.Fragment>
                    ))}
                    <ArrowDown />
                    <Terminal label="End" compact />
                  </div>
                )}
              </div>
            </React.Fragment>
          ))}
          <ArrowCell />
          <Terminal label="End" />
        </div>
      </div>
      <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">Main flow total: {total} {total === 1 ? 'day' : 'days'}. Sub-steps run in order beneath their step.</p>
    </div>
  );
}

function StepRow({ step, index, count, onChange, onMove, onRemove, sub, extra }) {
  const btn = 'px-1 text-xs text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 disabled:opacity-30 disabled:hover:text-gray-500';
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="text-xs text-gray-400 w-5 text-right">{sub ? '↳' : index + 1}</span>
      <input className="form-input w-64 max-w-full py-1 text-sm" placeholder={sub ? 'Sub-step name' : 'Step name'} aria-label="Name" value={step.name} maxLength={100} onChange={(e) => onChange({ name: e.target.value })} />
      <input className="form-input w-20 py-1 text-sm" type="number" min="1" step="1" placeholder="0" aria-label="SLA days" value={step.sla_days} onChange={(e) => onChange({ sla_days: e.target.value })} />
      <span className="text-xs text-gray-500 dark:text-gray-400 w-8">{Number(step.sla_days) === 1 ? 'day' : 'days'}</span>
      <button type="button" className={btn} onClick={() => onMove(-1)} disabled={index === 0} aria-label="Move up">▲</button>
      <button type="button" className={btn} onClick={() => onMove(1)} disabled={index === count - 1} aria-label="Move down">▼</button>
      {extra}
      <button type="button" className="text-red-500 hover:text-red-600 text-xs font-medium" onClick={onRemove}>Remove</button>
    </div>
  );
}

function SlaTargets() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [steps, setSteps] = useState([]);
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [expanded, setExpanded] = useState(() => new Set()); // step keys whose sub-steps are shown; collapsed by default
  const toggle = (key, on) => setExpanded((p) => { const n = new Set(p); (on ?? !n.has(key)) ? n.add(key) : n.delete(key); return n; });

  useEffect(() => {
    api().then((d) => setSteps(fromApi(d)))
      .catch((e) => setError(`Could not load SLA targets: ${e.message}. Is the middleware running (cd middleware && npm start)?`))
      .finally(() => setLoading(false));
  }, []);

  const edit = (fn) => { setSteps(fn); setDirty(true); setSaved(false); };
  const patchStep = (i, patch) => edit((l) => l.map((s, k) => (k === i ? { ...s, ...patch } : s)));
  const patchSub = (i, j, patch) => edit((l) => l.map((s, k) => (k === i ? { ...s, substeps: s.substeps.map((c, m) => (m === j ? { ...c, ...patch } : c)) } : s)));

  const save = async () => {
    const msg = validate(steps);
    if (msg) return setError(msg);
    setSaving(true);
    setError('');
    try {
      setSteps(fromApi(await api({ method: 'PUT', body: JSON.stringify({ steps: toApi(steps) }) })));
      setDirty(false);
      setSaved(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const card = 'bg-white dark:bg-gray-800 shadow-xs rounded-xl p-6';

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      <div className="relative flex flex-col flex-1 overflow-y-auto overflow-x-hidden">
        <Header sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
        <main className="grow">
          <div className="px-4 sm:px-6 lg:px-8 py-8 w-full max-w-9xl mx-auto space-y-6">
            <div className="sm:flex sm:justify-between sm:items-center">
              <div>
                <h1 className="text-2xl md:text-3xl text-gray-800 dark:text-gray-100 font-bold">SLA Targets</h1>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Define the sourcing steps and the SLA, in days, for each.</p>
              </div>
              <div className="flex items-center gap-3 mt-4 sm:mt-0">
                {saved && !dirty && <span className="text-sm text-emerald-600">Saved</span>}
                <button className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60" onClick={save} disabled={saving || loading || !dirty}>
                  {saving ? 'Saving…' : 'Save'}
                </button>
              </div>
            </div>

            {error && <div className="px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600" role="alert">{error}</div>}

            <section className={card} aria-label="Sourcing flow">
              <h2 className="font-semibold text-gray-800 dark:text-gray-100 mb-4">Sourcing flow</h2>
              {loading ? <p className="text-sm">Loading…</p> : <FlowDiagram steps={steps} />}
            </section>

            <section className={`${card} !p-4 space-y-2`} aria-label="Steps">
              <h2 className="font-semibold text-gray-800 dark:text-gray-100">Steps</h2>
              {steps.map((s, i) => (
                <div key={s.key} className="space-y-1 pb-2 border-b border-gray-100 dark:border-gray-700/60 last:border-0 last:pb-0">
                  <StepRow
                    step={s} index={i} count={steps.length}
                    onChange={(p) => patchStep(i, p)}
                    onMove={(d) => edit((l) => move(l, i, d))}
                    onRemove={() => edit((l) => l.filter((_, k) => k !== i))}
                    extra={
                      <>
                        {s.substeps.length > 0 && (
                          <button type="button" className="text-xs text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 whitespace-nowrap" onClick={() => toggle(s.key)} aria-expanded={expanded.has(s.key)}>
                            {expanded.has(s.key) ? '▾' : '▸'} {s.substeps.length} sub-{s.substeps.length === 1 ? 'step' : 'steps'}
                          </button>
                        )}
                        <button type="button" className="text-violet-600 hover:text-violet-700 text-xs font-medium whitespace-nowrap" onClick={() => { patchStep(i, { substeps: [...s.substeps, blank()] }); toggle(s.key, true); }}>+ Sub-step</button>
                      </>
                    }
                  />
                  {expanded.has(s.key) && s.substeps.map((c, j) => (
                    <div key={c.key} className="pl-7">
                      <StepRow
                        sub step={c} index={j} count={s.substeps.length}
                        onChange={(p) => patchSub(i, j, p)}
                        onMove={(d) => edit((l) => l.map((x, k) => (k === i ? { ...x, substeps: move(x.substeps, j, d) } : x)))}
                        onRemove={() => edit((l) => l.map((x, k) => (k === i ? { ...x, substeps: x.substeps.filter((_, m) => m !== j) } : x)))}
                      />
                    </div>
                  ))}
                </div>
              ))}
              <button type="button" className="btn-sm border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={() => edit((l) => [...l, { ...blank(), substeps: [] }])}>
                + Add step
              </button>
            </section>
          </div>
        </main>
      </div>
    </div>
  );
}

export default SlaTargets;
