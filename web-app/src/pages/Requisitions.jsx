import React, { useState, useEffect, useCallback } from 'react';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import aiIcon from '../images/ai_sparkle_icon.svg';
import { useNavigate } from 'react-router-dom';
import Markdown from 'react-markdown';
import useCloseOnEscape from '../utils/useCloseOnEscape';

const STATUS_STYLES = {
  'New': 'bg-sky-500/15 text-sky-600',
  'In-Progress': 'bg-amber-500/15 text-amber-600',
  'Fulfilled': 'bg-emerald-500/15 text-emerald-600',
  'Canceled': 'bg-gray-500/15 text-gray-500 dark:text-gray-400',
};

const EMPTY_FORM = { title: '', skill_desc: '', role_family: '', level: '', target_close_days: '30', num_roles: '1', jd_quality: '' };

async function api(path, options) {
  const res = await fetch(`/api/requisitions${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.details = data?.details;
    throw err;
  }
  return data;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Days left until the target close date (opened date + target days), by calendar day.
// Returns { text, delayed }.
function daysRemaining(openedAt, targetDays) {
  const opened = new Date(openedAt);
  if (isNaN(opened)) return { text: '—', delayed: false };
  const today = new Date();
  const startOfDay = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const elapsed = Math.round((startOfDay(today) - startOfDay(opened)) / MS_PER_DAY);
  const remaining = Number(targetDays) - elapsed;
  if (remaining < 0) {
    const n = Math.abs(remaining);
    return { text: `${n} ${n === 1 ? 'day' : 'days'} delayed`, delayed: true };
  }
  return { text: `${remaining} ${remaining === 1 ? 'day' : 'days'}`, delayed: false };
}

// Tailwind-styled renderers for markdown (no typography plugin in this project).
const MD_COMPONENTS = {
  h1: (p) => <h1 className="text-xl font-bold mt-5 mb-2 first:mt-0" {...p} />,
  h2: (p) => <h2 className="text-lg font-semibold mt-5 mb-2 first:mt-0" {...p} />,
  h3: (p) => <h3 className="text-base font-semibold mt-4 mb-1 first:mt-0" {...p} />,
  h4: (p) => <h4 className="text-sm font-semibold mt-3 mb-1" {...p} />,
  p: (p) => <p className="mb-3 leading-relaxed" {...p} />,
  ul: (p) => <ul className="list-disc pl-6 mb-3 space-y-1" {...p} />,
  ol: (p) => <ol className="list-decimal pl-6 mb-3 space-y-1" {...p} />,
  strong: (p) => <strong className="font-semibold" {...p} />,
  a: (p) => <a className="text-violet-600 underline" target="_blank" rel="noreferrer noopener" {...p} />,
  hr: () => <hr className="my-4 border-gray-200 dark:border-gray-700/60" />,
  blockquote: (p) => <blockquote className="border-l-4 border-gray-200 dark:border-gray-700 pl-3 italic mb-3" {...p} />,
  code: (p) => <code className="rounded bg-gray-100 dark:bg-gray-700/60 px-1 py-0.5 text-xs" {...p} />,
};

const PREVIEW_WORDS = 25;

// First 25 words as plain text (markdown symbols removed), with an ellipsis when truncated.
function preview(markdown = '') {
  const words = markdown.replace(/[#*_`>~]+/g, '').split(/\s+/).filter(Boolean);
  return words.length > PREVIEW_WORDS ? `${words.slice(0, PREVIEW_WORDS).join(' ')}…` : words.join(' ');
}

function DescriptionModal({ req, onClose }) {
  useCloseOnEscape(onClose);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-2xl max-h-[85vh] flex flex-col"
        role="dialog" aria-modal="true" aria-label={`Job description for ${req.title}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 px-6 py-4 border-b border-gray-100 dark:border-gray-700/60">
          <div>
            <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">{req.title}</h2>
            <div className="text-xs text-gray-500 dark:text-gray-400">{req.req_id} · Job description{req.jd_quality ? ` · ${req.jd_quality} quality` : ''}</div>
          </div>
          <button className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 text-xl leading-none" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="overflow-y-auto px-6 py-4 text-sm text-gray-800 dark:text-gray-100">
          <Markdown components={MD_COMPONENTS}>{req.skill_desc}</Markdown>
        </div>
      </div>
    </div>
  );
}

function Field({ label, error, children }) {
  return (
    <div>
      {label && <label className="block text-sm font-medium mb-1">{label}</label>}
      {children}
      {error && <div className="text-xs mt-1 text-red-500">{error}</div>}
    </div>
  );
}

function AiJdGenerator({ form, onGenerated }) { // onGenerated(text, quality)
  const [open, setOpen] = useState(false);
  const [meta, setMeta] = useState(null); // { qualities, prompts }
  const [quality, setQuality] = useState('');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const toggle = async () => {
    setError('');
    if (open) return setOpen(false);
    setOpen(true);
    if (!meta) {
      try { setMeta(await api('/jd-prompts')); } catch (e) { setError(e.message); }
    }
  };

  const choose = (q) => {
    setQuality(q);
    setPrompt(meta.prompts[q]);
  };

  const generate = async () => {
    setBusy(true);
    setError('');
    try {
      const { skill_desc } = await api('/generate-jd', {
        method: 'POST',
        body: JSON.stringify({ title: form.title, role_family: form.role_family, level: form.level, quality, prompt }),
      });
      onGenerated(skill_desc, quality.replace(/ Quality$/, ''));
      setOpen(false);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
      <label className="block text-sm font-medium">Job description (skills)</label>
      <button
        type="button"
        onClick={toggle}
        className="inline-flex items-center gap-1 text-xs font-medium px-2 py-1 rounded-md border border-violet-500/40 text-violet-600 hover:bg-violet-500/10"
        aria-expanded={open}
      >
        <img src={aiIcon} width={16} height={16} alt="" aria-hidden="true" />
        AI
        <span className="sr-only"> – generate job description</span>
      </button>
      </div>

      {open && (
        <div className="mt-2 p-3 rounded-lg border border-gray-200 dark:border-gray-700/60 bg-gray-50 dark:bg-gray-900/40 space-y-3">
          <div className="text-sm font-medium">Quality of job description</div>
          <div className="flex flex-wrap gap-4">
            {(meta?.qualities || []).map((q) => (
              <label key={q} className="flex items-center text-sm">
                <input type="radio" name="jd-quality" className="form-radio" checked={quality === q} onChange={() => choose(q)} />
                <span className="ml-2">{q}</span>
              </label>
            ))}
          </div>

          {quality && (
            <div>
              <label className="block text-xs font-medium mb-1">Prompt (you can customize it; {'{{title}}'}, {'{{role_family}}'} and {'{{level}}'} are filled in from the form)</label>
              <textarea className="form-textarea w-full text-xs" rows={8} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
            </div>
          )}
          {error && <div className="text-xs text-red-500">{error}</div>}

          <div className="flex justify-end">
            <button
              type="button"
              onClick={generate}
              disabled={busy || !quality || !prompt.trim() || !form.title.trim()}
              className="btn-sm bg-violet-500 hover:bg-violet-600 text-white disabled:opacity-60"
            >
              {busy ? 'Generating…' : 'Generate'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Title input that suggests matching titles from Requisition History (any level, A-Z); choosing one fills title, role family and level.
function TitleInput({ value, onChange, onPick, onOpenChange }) {
  const [items, setItems] = useState([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const q = value.trim();

  useEffect(() => {
    if (!q) { setItems([]); return undefined; }
    const ctl = new AbortController();
    const t = setTimeout(() => {
      fetch(`/api/history/requisitions/titles?q=${encodeURIComponent(q)}`, { signal: ctl.signal })
        .then((r) => (r.ok ? r.json() : []))
        .then((d) => { setItems(d); setActive(-1); })
        .catch(() => {});
    }, 150);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [q]);

  const show = open && items.length > 0;
  useEffect(() => { onOpenChange(show); }, [show, onOpenChange]);
  const pick = (it) => { onPick(it); setOpen(false); };

  const onKeyDown = (e) => {
    if (!show) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => (a + 1) % items.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => (a <= 0 ? items.length - 1 : a - 1)); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); pick(items[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); }
  };

  return (
    <div className="relative">
      <input className="form-input w-full" value={value} onChange={(e) => { onChange(e); setOpen(true); }} onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={onKeyDown} placeholder="e.g. Senior Backend Engineer" role="combobox" aria-expanded={show} aria-autocomplete="list" aria-controls="title-suggestions" autoComplete="off" />
      {show && (
        <ul id="title-suggestions" role="listbox" className="absolute z-10 mt-1 w-full max-h-60 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700/60 bg-white dark:bg-gray-800 shadow-lg py-1 text-sm">
          <li className="px-3 py-1 text-xs text-gray-500 dark:text-gray-400" aria-hidden="true">Matching titles from Requisition History</li>
          {items.map((it, i) => (
            <li key={`${it.title}|${it.level}`} role="option" aria-selected={i === active} onMouseDown={(e) => { e.preventDefault(); pick(it); }}
              className={`px-3 py-2 cursor-pointer ${i === active ? 'bg-violet-500/10' : 'hover:bg-gray-50 dark:hover:bg-gray-700/30'}`}>
              <div className="font-medium text-gray-800 dark:text-gray-100">{it.title}</div>
              <div className="text-xs text-gray-500 dark:text-gray-400">{it.role_family} · {it.level} · {it.requisitions} past {it.requisitions === 1 ? 'requisition' : 'requisitions'}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RequisitionForm({ options, onClose, onCreated }) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [errors, setErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [saving, setSaving] = useState(false);
  const [suggesting, setSuggesting] = useState(false);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const jdReady = Boolean(form.title.trim() && form.role_family && form.level);
  useCloseOnEscape(onClose, !suggesting); // Esc closes the suggestions first
  const levelDesc = options.levels.find((l) => l.value === form.level)?.desc;

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    setSubmitError('');
    try {
      await api('', {
        method: 'POST',
        body: JSON.stringify({ ...form, target_close_days: Number(form.target_close_days), num_roles: Number(form.num_roles) }),
      });
      onCreated();
    } catch (err) {
      setErrors(err.details || {});
      setSubmitError(err.details ? '' : err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label="New requisition">
      <form onSubmit={submit} className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-xl max-h-full overflow-y-auto p-6 space-y-4">
        <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">New requisition</h2>

        <Field label="Title" error={errors.title}>
          <TitleInput value={form.title} onChange={set('title')} onOpenChange={setSuggesting}
            onPick={(it) => setForm((f) => ({ ...f, title: it.title, role_family: it.role_family, level: it.level }))} />
        </Field>
        <div className="grid sm:grid-cols-2 gap-4">
          <Field label="Role family" error={errors.role_family}>
            <select className="form-select w-full" value={form.role_family} onChange={set('role_family')}>
              <option value="">Select…</option>
              {options.role_families.map((r) => <option key={r}>{r}</option>)}
            </select>
          </Field>
          <Field label="Target close (days)" error={errors.target_close_days}>
            <input className="form-input w-full" type="number" min="1" step="1" value={form.target_close_days} onChange={set('target_close_days')} />
          </Field>
        </div>
        <Field label="Number of roles" error={errors.num_roles}>
          <input className="form-input w-full" type="number" min="1" step="1" value={form.num_roles} onChange={set('num_roles')} />
        </Field>
        <Field label="Level" error={errors.level}>
          <select className="form-select w-full" value={form.level} onChange={set('level')}>
            <option value="">Select…</option>
            {options.levels.map((l) => <option key={l.value}>{l.value}</option>)}
          </select>
          {levelDesc && <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">{levelDesc}</div>}
        </Field>

        {/* Job description (and AI helper) appear once title, role family and level are filled */}
        {jdReady ? (
          <div>
            <AiJdGenerator form={form} onGenerated={(text, q) => setForm((f) => ({ ...f, skill_desc: text, jd_quality: q }))} />
            <Field label="" error={errors.skill_desc}>
              <textarea className="form-textarea w-full" rows={6} value={form.skill_desc} onChange={set('skill_desc')} />
            </Field>
          </div>
        ) : (
          <p className="text-xs text-gray-500 dark:text-gray-400">Fill in the title, role family and level to add the job description.</p>
        )}

        <p className="text-xs text-gray-500 dark:text-gray-400">Requisition ID and opened date are generated automatically; status starts as New.</p>
        {submitError && <div className="text-sm text-red-500">{submitError}</div>}

        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={saving || !form.skill_desc.trim() || !(Number(form.num_roles) >= 1)} title={!form.skill_desc.trim() ? "Add a job description to create the requisition" : undefined} className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60">
            {saving ? 'Saving…' : 'Create requisition'}
          </button>
        </div>
      </form>
    </div>
  );
}

function Requisitions() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [rows, setRows] = useState([]);
  const [options, setOptions] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [descReq, setDescReq] = useState(null);
  const navigate = useNavigate();
  // Rows that are past New open that requisition in the Sourcing Flow view.
  const openFlow = (r) => navigate(`/sourcing/flow?req=${encodeURIComponent(r.req_id)}`);

  const load = useCallback(async () => {
    try {
      const [list, opts] = await Promise.all([api(''), api('/options')]);
      setRows(list);
      setOptions(opts);
      setError('');
    } catch (e) {
      setError(`Could not load requisitions: ${e.message}. Is the middleware running (cd middleware && npm start)?`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const cancel = async (r) => {
    if (!window.confirm(`Cancel requisition ${r.req_id} (${r.title})? This permanently deletes the requisition and all its candidates, sourcing history and interview data. This cannot be undone.`)) return;
    try {
      await api(`/${r.req_id}`, { method: 'PUT', body: JSON.stringify({ status: 'Canceled' }) });
      load();
    } catch (e) {
      setError(e.details?.status || e.message);
    }
  };

  const th = 'px-4 py-3 text-left text-xs font-semibold uppercase text-gray-500 whitespace-nowrap';
  const td = 'px-4 py-3 text-sm text-gray-800 dark:text-gray-100 align-top';

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />

      <div className="relative flex flex-col flex-1 overflow-y-auto overflow-x-hidden">
        <Header sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />

        <main className="grow">
          <div className="px-4 sm:px-6 lg:px-8 py-8 w-full max-w-9xl mx-auto">
            <div className="sm:flex sm:justify-between sm:items-center mb-8">
              <h1 className="text-2xl md:text-3xl text-gray-800 dark:text-gray-100 font-bold mb-4 sm:mb-0">Requisitions</h1>
              <button
                className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60"
                disabled={!options}
                onClick={() => setShowForm(true)}
              >
                <svg className="fill-current shrink-0 mr-2" width="16" height="16" viewBox="0 0 16 16">
                  <path d="M15 7H9V1c0-.6-.4-1-1-1S7 .4 7 1v6H1c-.6 0-1 .4-1 1s.4 1 1 1h6v6c0 .6.4 1 1 1s1-.4 1-1V9h6c.6 0 1-.4 1-1s-.4-1-1-1z" />
                </svg>
                New requisition
              </button>
            </div>

            {error && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600">{error}</div>}

            <div className="bg-white dark:bg-gray-800 shadow-xs rounded-xl overflow-x-auto">
              <table className="table-auto w-full">
                <thead className="border-b border-gray-100 dark:border-gray-700/60">
                  <tr>
                    <th className={th}>Req ID</th>
                    <th className={th}>Title</th>
                    <th className={th}>Description</th>
                    <th className={th}>Role family</th>
                    <th className={th}>Level</th>
                    <th className={th}>Roles</th>
                    <th className={th}>Opened</th>
                    <th className={th}>Status</th>
                    <th className={th}>Days Remaining</th>
                    <th className={th}></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700/60">
                  {loading && <tr><td className={td} colSpan={10}>Loading…</td></tr>}
                  {!loading && rows.length === 0 && !error && (
                    <tr><td className={`${td} text-center py-10`} colSpan={10}>No requisitions yet. Create the first one.</td></tr>
                  )}
                  {rows.map((r) => (
                    <tr
                      key={r.req_id}
                      className={r.status === 'New' ? '' : 'cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700/30 focus-visible:bg-gray-50 dark:focus-visible:bg-gray-700/30 outline-none'}
                      title={r.status === 'New' ? undefined : 'Open in Sourcing Flow'}
                      tabIndex={r.status === 'New' ? undefined : 0}
                      onClick={r.status === 'New' ? undefined : () => openFlow(r)}
                      onKeyDown={r.status === 'New' ? undefined : (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) openFlow(r); }}
                    >
                      <td className={`${td} font-medium whitespace-nowrap`}>{r.req_id}</td>
                      <td className={td}>{r.title}</td>
                      <td
                        className={`${td} max-w-md cursor-pointer`}
                        title="Click to view the full job description"
                        tabIndex={0}
                        onClick={(e) => { e.stopPropagation(); setDescReq(r); }}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); setDescReq(r); } }}
                      >
                        {preview(r.skill_desc)}
                      </td>
                      <td className={`${td} whitespace-nowrap`}>{r.role_family}</td>
                      <td className={`${td} whitespace-nowrap`}>{r.level}</td>
                      <td className={td}>{r.num_roles}</td>
                      <td className={`${td} whitespace-nowrap`}>{new Date(r.opened_at).toLocaleDateString()}</td>
                      <td className={td}>
                        <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ${STATUS_STYLES[r.status]}`}>{r.status}</span>
                      </td>
                      {(() => {
                        const d = daysRemaining(r.opened_at, r.target_close_days);
                        return <td className={`${td} whitespace-nowrap ${d.delayed ? 'text-red-500 font-medium' : ''}`}>{d.text}</td>;
                      })()}
                      <td className={`${td} whitespace-nowrap text-right`}>
                        {(r.status === 'New' || r.status === 'In-Progress') && (
                          <button className="text-red-500 hover:text-red-600 font-medium" onClick={(e) => { e.stopPropagation(); cancel(r); }}>Cancel</button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </main>
      </div>

      {descReq && <DescriptionModal req={descReq} onClose={() => setDescReq(null)} />}

      {showForm && options && (
        <RequisitionForm
          options={options}
          onClose={() => setShowForm(false)}
          onCreated={() => { setShowForm(false); load(); }}
        />
      )}
    </div>
  );
}

export default Requisitions;
