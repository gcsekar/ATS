import React, { useState, useEffect, useCallback, useMemo } from 'react';

import Sidebar from '../partials/Sidebar';
import Header from '../partials/Header';
import useCloseOnEscape from '../utils/useCloseOnEscape';
import { api } from './Interviewers';
import aiIcon from '../images/ai_sparkle_icon.svg';
import { TIMES, label12 } from '../utils/interviewTimes';

// Pages > Interviewers > Availability (KAN-38): when an interviewer is NOT available. Weekends and US federal holidays are always
// unavailable (every interviewer is assumed to be in the USA), so only the other times are entered here.

const STATUS = {
  available: ['Available', 'bg-green-500/15 text-green-700 dark:text-green-400'],
  partly: ['Partly unavailable', 'bg-amber-500/15 text-amber-700 dark:text-amber-400'],
  unavailable: ['Unavailable', 'bg-red-500/15 text-red-700 dark:text-red-400'],
  weekend: ['Weekend', 'bg-gray-500/15 text-gray-600 dark:text-gray-300'],
  holiday: ['US holiday', 'bg-violet-500/15 text-violet-700 dark:text-violet-400'],
};
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_MS = 86400000;
const prettyDate = (d) => new Date(`${d}T00:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
const today = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
const addDays = (isoDate, n) => new Date(new Date(`${isoDate}T00:00:00Z`).getTime() + n * DAY_MS).toISOString().slice(0, 10);

const DEFAULT_FROM = TIMES[0], DEFAULT_TO = TIMES[TIMES.length - 1];

const pretty = (v) => { const [d, t] = v.split('T'); return `${prettyDate(d)}, ${label12(t)}`; };
// All-day windows: whole days, stored as midnight of the first day to midnight after the last day (12/12 to 12/14 is Dec 12 00:00 to Dec 15 00:00).
export const isAllDay = (w) => Boolean(w?.unavailable_from?.endsWith('T00:00') && w?.unavailable_to?.endsWith('T00:00') && w.unavailable_to > w.unavailable_from);
// How a window reads in the list: all-day windows show whole days, the last day inclusive.
const shownRange = (w) => (isAllDay(w)
  ? [`${prettyDate(w.unavailable_from.slice(0, 10))} · All day`, `${prettyDate(addDays(w.unavailable_to.slice(0, 10), -1))} · All day`]
  : [pretty(w.unavailable_from), pretty(w.unavailable_to)]);

// A date control that can be typed into or picked from the calendar (the browser's date field), and a time drop-down.
const DateField = ({ id, value, onChange, autoFocus }) => (
  <input id={id} type="date" className="form-input w-full" min="2020-01-01" max="2099-12-31" value={value} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus} />
);
function TimeField({ id, value, onChange }) {
  const options = TIMES.includes(value) || !value ? TIMES : [...TIMES, value].sort(); // keep an older, off-schedule time editable
  return (
    <select id={id} className="form-select w-full" aria-label="Time (PST)" value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map((t) => <option key={t} value={t}>{label12(t)}{TIMES.includes(t) ? '' : ' (current)'}</option>)}
    </select>
  );
}

function WindowForm({ interviewer, initial, onClose, onSaved }) {
  const isNew = !initial.id;
  const allDayWindow = isAllDay(initial);
  const split = (iso, fallbackTime) => ({ date: iso ? iso.slice(0, 10) : '', time: iso ? iso.slice(11, 16) : fallbackTime });
  const [allDay, setAllDay] = useState(allDayWindow);
  const [from, setFrom] = useState(allDayWindow ? { date: initial.unavailable_from.slice(0, 10), time: DEFAULT_FROM } : split(initial.unavailable_from, DEFAULT_FROM));
  const [to, setTo] = useState(allDayWindow ? { date: addDays(initial.unavailable_to.slice(0, 10), -1), time: DEFAULT_TO } : split(initial.unavailable_to, DEFAULT_TO));
  const [errors, setErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [saving, setSaving] = useState(false);
  useCloseOnEscape(onClose);

  const submit = async (e) => {
    e.preventDefault();
    const bad = {};
    let unavailable_from, unavailable_to;
    if (!from.date) bad.unavailable_from = 'Choose a date.';
    if (allDay) {
      const last = to.date || from.date; // empty: just that one day
      if (from.date && last < from.date) bad.unavailable_to = 'The last day must not be before the first day.';
      if (from.date && !bad.unavailable_to) { unavailable_from = `${from.date}T00:00`; unavailable_to = `${addDays(last, 1)}T00:00`; }
    } else {
      if (!to.date) bad.unavailable_to = 'Choose a date.';
      if (from.date && to.date) {
        unavailable_from = `${from.date}T${from.time}`;
        unavailable_to = `${to.date}T${to.time}`;
        if (unavailable_to <= unavailable_from) bad.unavailable_to = 'This must be after the “from” date and time.';
      }
    }
    if (Object.keys(bad).length) { setErrors(bad); return; }
    setSaving(true);
    setErrors({});
    setSubmitError('');
    try {
      await api(`/${interviewer.interviewer_id}/availability${isNew ? '' : `/${initial.id}`}`, { method: isNew ? 'POST' : 'PUT', body: JSON.stringify({ unavailable_from, unavailable_to }) });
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label={isNew ? 'Add unavailability' : 'Edit unavailability'}>
      <form onSubmit={submit} className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-md p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">{isNew ? 'Add unavailability' : 'Edit unavailability'}</h2>
          <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">{interviewer.name} · {interviewer.interviewer_id}. Times are Pacific time (PST), 8:00 AM to 5:00 PM.</div>
        </div>
        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="block text-sm font-medium" htmlFor="av-from">{allDay ? 'Unavailable on / from' : 'Unavailable from'} <span className="text-red-500">*</span></label>
            <label className="flex items-center gap-1.5 text-sm cursor-pointer">
              <input type="checkbox" className="form-checkbox" checked={allDay} onChange={(e) => { setAllDay(e.target.checked); setErrors({}); }} />
              All day
            </label>
          </div>
          <div className={allDay ? '' : 'grid grid-cols-[1fr_auto] gap-2'}>
            <DateField id="av-from" value={from.date} onChange={(date) => setFrom((f) => ({ ...f, date }))} autoFocus />
            {!allDay && <TimeField id="av-from-time" value={from.time} onChange={(time) => setFrom((f) => ({ ...f, time }))} />}
          </div>
          {err('unavailable_from')}
        </div>
        <div>
          <label className="block text-sm font-medium mb-1" htmlFor="av-to">{allDay ? 'Unavailable through (last day, optional)' : 'Unavailable to'} {!allDay && <span className="text-red-500">*</span>}</label>
          <div className={allDay ? '' : 'grid grid-cols-[1fr_auto] gap-2'}>
            <DateField id="av-to" value={to.date} onChange={(date) => setTo((t) => ({ ...t, date }))} />
            {!allDay && <TimeField id="av-to-time" value={to.time} onChange={(time) => setTo((t) => ({ ...t, time }))} />}
          </div>
          {err('unavailable_to')}
          <div className="text-xs mt-1 text-gray-500 dark:text-gray-400">
            {allDay ? 'All day means unavailable for the whole day. Leave the last day empty for a single day, or choose it for several days in a row.'
              : 'Type a date or pick it from the calendar; choose a time in 30-minute steps.'}
          </div>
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

// The AI button: simulates availability for ALL interviewers (KAN-40) from PTO days and a per-type availability share.
function GenerateAvailabilityDialog({ interviewers, onClose, onDone }) {
  const [cfg, setCfg] = useState({ defaults: { pto_days: 1, engineering_availability_pct: 30, non_engineering_availability_pct: 50, blocked_weekday: null, replace: true }, period_days: 28, max_pto_days: 20 });
  const [pto, setPto] = useState(1);
  const [eng, setEng] = useState(30);
  const [non, setNon] = useState(50);
  const [blocked, setBlocked] = useState('');
  const [replace, setReplace] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useCloseOnEscape(busy ? () => {} : onClose);

  useEffect(() => {
    api('/generate-availability').then((c) => { setCfg(c); setPto(c.defaults.pto_days); setEng(c.defaults.engineering_availability_pct); setNon(c.defaults.non_engineering_availability_pct); setBlocked(c.defaults.blocked_weekday ?? ''); setReplace(c.defaults.replace); }).catch(() => {});
  }, []);

  const nEng = interviewers.filter((i) => i.interview_type === 'Engineering').length;
  const nNon = interviewers.length - nEng;
  const int = (set) => (e) => set(e.target.value === '' ? NaN : parseInt(e.target.value, 10));
  const okPct = (v) => Number.isInteger(v) && v >= 5 && v <= 100;
  const valid = Number.isInteger(pto) && pto >= 0 && pto <= cfg.max_pto_days && okPct(eng) && okPct(non) && interviewers.length > 0;
  const awayText = (n, pct) => (okPct(pct) ? `about ${Math.round((n * pct) / 100)} of ${n} available each working day` : '');

  const run = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onDone(await api('/generate-availability', { method: 'POST', body: JSON.stringify({ pto_days: pto, engineering_availability_pct: eng, non_engineering_availability_pct: non, blocked_weekday: blocked || null, replace, from: today() }) }));
    } catch (err) { setError(err.details ? Object.values(err.details).join('; ') : err.message); setBusy(false); }
  };
  const field = (id, label, value, set, props, hint) => (
    <div>
      <label className="block text-sm font-medium text-gray-800 dark:text-gray-100 mb-1.5" htmlFor={id}>{label}</label>
      <input id={id} type="number" className="form-input w-full" value={Number.isNaN(value) ? '' : value} onChange={int(set)} {...props} />
      {hint && <div className="text-xs leading-5 mt-2 text-gray-500 dark:text-gray-400">{hint}</div>}
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 p-4" role="dialog" aria-modal="true" aria-label="Generate availability">
      <form onSubmit={run} className="bg-white dark:bg-gray-800 rounded-xl shadow-lg w-full max-w-[44.8rem] max-h-full overflow-y-auto p-6 space-y-6">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-gray-800 dark:text-gray-100"><img src={aiIcon} width={20} height={20} alt="" aria-hidden="true" />Generate availability</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Simulates when <strong>all {interviewers.length} interviewers</strong> are unavailable over the next {cfg.period_days / 7} weeks, so the agents have availability to analyse.
            Weekends and US holidays are skipped. Times are Pacific time (PST).
          </p>
        </div>

        {field('gen-pto', 'PTO days per interviewer', pto, setPto, { min: 0, max: cfg.max_pto_days }, `Whole days off on working days within the next ${cfg.period_days / 7} weeks, chosen at random for each interviewer. Default ${cfg.defaults.pto_days}.`)}

        <div>
          <div className="text-sm font-medium text-gray-800 dark:text-gray-100 mb-1.5">Force availability constraints</div>
          <p className="text-xs leading-5 text-gray-500 dark:text-gray-400 mb-4">The share of each interview type available on every working day, from 5% to 100%. Use a low number to make a type very busy, 100% for no constraint. PTO days count towards the people away that day.</p>
          <div className="grid sm:grid-cols-2 gap-x-4 gap-y-5">
            {field('gen-eng', 'Engineering (% available per day)', eng, setEng, { min: 5, max: 100 }, awayText(nEng, eng) || 'Enter 5 to 100.')}
            {field('gen-non', 'Non-Engineering (% available per day)', non, setNon, { min: 5, max: 100 }, awayText(nNon, non) || 'Enter 5 to 100.')}
          </div>
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-800 dark:text-gray-100 mb-1.5" htmlFor="gen-blocked">Day of the week nobody is available</label>
          <select id="gen-blocked" className="form-select w-full" value={blocked} onChange={(e) => setBlocked(e.target.value)}>
            <option value="">None</option>
            {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].map((d) => <option key={d}>{d}</option>)}
          </select>
          <div className="text-xs leading-5 mt-2 text-gray-500 dark:text-gray-400">Optional. Pick one weekday and every interviewer is unavailable all day on it, every week. For example Monday, when everyone is busy. Leave it as None for no such day.</div>
        </div>

        <label className="flex items-start gap-2 text-sm text-gray-800 dark:text-gray-100">
          <input type="checkbox" className="form-checkbox mt-0.5" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
          <span>Replace the unavailability already entered for these weeks
            <span className="block text-xs leading-5 mt-1 text-gray-500 dark:text-gray-400">Recommended for a fresh simulation. If unticked, the existing entries are kept and days that already have one are not given again.</span></span>
        </label>

        {interviewers.length === 0 && <div className="text-sm text-amber-700 dark:text-amber-400">There are no interviewers. Add or generate some under Settings → Interviewers → List of Interviewers first.</div>}
        {error && <div className="text-sm text-red-500" role="alert">{error}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300 disabled:opacity-60" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" disabled={busy || !valid} className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white disabled:opacity-60">{busy ? 'Generating…' : 'Generate'}</button>
        </div>
      </form>
    </div>
  );
}

function InterviewerAvailability() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [interviewers, setInterviewers] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [q, setQ] = useState('');
  const [windows, setWindows] = useState([]);
  const [calendar, setCalendar] = useState([]);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);
  const [generating, setGenerating] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => { api().then(setInterviewers).catch((e) => setError(`Could not load interviewers: ${e.message}. Is the middleware running (cd middleware && npm start)?`)); }, []);

  const selected = interviewers.find((i) => i.interviewer_id === selectedId) ?? null;
  // The interviewer picker is searchable by ID or name
  const matches = useMemo(() => {
    const term = q.trim().toLowerCase();
    return interviewers.filter((i) => !term || i.name.toLowerCase().includes(term) || i.interviewer_id.toLowerCase().includes(term));
  }, [interviewers, q]);

  const loadSelected = useCallback(async () => {
    if (!selectedId) { setWindows([]); setCalendar([]); return; }
    try {
      const [w, c] = await Promise.all([api(`/${selectedId}/availability`), api(`/${selectedId}/calendar?from=${today()}&days=28`)]);
      setWindows(w); setCalendar(c); setError('');
    } catch (e) { setError(e.message); }
  }, [selectedId]);
  useEffect(() => { loadSelected(); }, [loadSelected]);

  const remove = async (w) => {
    if (!window.confirm(`Delete the unavailability from ${shownRange(w)[0]} to ${shownRange(w)[1]}?`)) return;
    try { await api(`/${selectedId}/availability/${w.id}`, { method: 'DELETE' }); await loadSelected(); } catch (e) { setError(e.message); }
  };

  const th = 'px-4 py-3 text-left text-xs font-semibold uppercase text-gray-500 whitespace-nowrap';
  const td = 'px-4 py-3 text-sm text-gray-800 dark:text-gray-100';
  const card = 'bg-white dark:bg-gray-800 shadow-xs rounded-xl';
  const leading = calendar.length ? calendar[0].weekday : 0;

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      <div className="relative flex flex-col flex-1 overflow-y-auto overflow-x-hidden">
        <Header sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
        <main className="grow">
          <div className="px-4 sm:px-6 lg:px-8 py-8 w-full max-w-9xl mx-auto">
            <div className="mb-6">
              <h1 className="text-2xl md:text-3xl text-gray-800 dark:text-gray-100 font-bold">Interviewer Availability</h1>
              <p className="text-sm text-gray-500 dark:text-gray-400 mt-1 max-w-3xl">
                Enter when an interviewer is <strong>not</strong> available. Every interviewer is assumed to be in the USA and is always unavailable on weekends and on standard US (federal) holidays, so those need no entry. Times are Pacific time (PST), 8:00 AM to 5:00 PM.
                The agents use this to understand interview scheduling delays.
              </p>
            </div>
            {error && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-red-500/10 text-red-600" role="alert">{error}</div>}
            {notice && <div className="mb-4 px-4 py-3 rounded-lg text-sm bg-emerald-500/10 text-emerald-600" role="status">{notice}</div>}

            <div className={`${card} p-4 mb-4`}>
              <label className="block text-sm font-medium mb-1" htmlFor="av-search">Interviewer</label>
              <div className="flex flex-wrap items-center gap-2">
                <input id="av-search" className="form-input w-64" placeholder="Search by ID or name" value={q} onChange={(e) => setQ(e.target.value)} />
                <select className="form-select w-72" aria-label="Choose an interviewer" value={selectedId} onChange={(e) => setSelectedId(e.target.value)}>
                  <option value="">{matches.length ? 'Choose an interviewer…' : 'No interviewer matches'}</option>
                  {matches.map((i) => <option key={i.interviewer_id} value={i.interviewer_id}>{i.interviewer_id} · {i.name} ({i.interview_type})</option>)}
                </select>
                {selected && <button className="btn bg-gray-900 text-gray-100 hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-800 dark:hover:bg-white" onClick={() => setEditing({})}>Add unavailability</button>}
                <button className="btn px-2.5 ml-auto border-violet-500/40 text-violet-600 hover:bg-violet-500/10" onClick={() => setGenerating(true)} aria-haspopup="dialog" title="Generate availability for all interviewers">
                  <img src={aiIcon} width={20} height={20} alt="" aria-hidden="true" />
                  <span className="sr-only">Generate availability for all interviewers</span>
                </button>
              </div>
              {interviewers.length === 0 && !error && <div className="text-xs mt-2 text-gray-500 dark:text-gray-400">There are no interviewers yet. Add them under Settings → Interviewers → List of Interviewers.</div>}
            </div>

            {selected && (
              <>
                <div className={`${card} overflow-x-auto mb-4`}>
                  <div className="px-4 pt-3 text-sm font-semibold text-gray-800 dark:text-gray-100">Unavailable windows · {selected.name} ({selected.interviewer_id})</div>
                  <table className="table-auto w-full">
                    <thead className="border-b border-gray-100 dark:border-gray-700/60">
                      <tr><th className={th}>Interviewer ID</th><th className={th}>Unavailable from</th><th className={th}>Unavailable to</th><th className={th}>Actions</th></tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-gray-700/60">
                      {windows.map((w) => (
                        <tr key={w.id}>
                          <td className={`${td} font-mono text-xs`}>{w.interviewer_id}</td>
                          <td className={`${td} whitespace-nowrap`}>{shownRange(w)[0]}</td>
                          <td className={`${td} whitespace-nowrap`}>{shownRange(w)[1]}</td>
                          <td className={`${td} whitespace-nowrap`}>
                            <button className="btn-sm border-gray-200 dark:border-gray-700/60 text-gray-800 dark:text-gray-300 mr-2" onClick={() => setEditing(w)}>Edit</button>
                            <button className="btn-sm border-gray-200 dark:border-gray-700/60 text-red-600 hover:text-red-700" onClick={() => remove(w)}>Delete</button>
                          </td>
                        </tr>
                      ))}
                      {windows.length === 0 && <tr><td className="px-4 py-6 text-sm text-center text-gray-500" colSpan={4}>No unavailability entered. Apart from weekends and US holidays, {selected.name} is available.</td></tr>}
                    </tbody>
                  </table>
                </div>

                <div className={`${card} p-4`}>
                  <div className="text-sm font-semibold text-gray-800 dark:text-gray-100 mb-2">Next four weeks</div>
                  <div className="grid grid-cols-7 gap-1 text-xs text-gray-500 dark:text-gray-400 mb-1">{DOW.map((d) => <div key={d} className="text-center">{d}</div>)}</div>
                  <div className="grid grid-cols-7 gap-1">
                    {Array.from({ length: leading }).map((_, k) => <div key={`pad${k}`} />)}
                    {calendar.map((d) => (
                      <div key={d.date} className={`rounded-md p-1.5 min-h-14 text-xs ${STATUS[d.status][1]}`} title={`${d.date}: ${STATUS[d.status][0]}${d.holiday ? ` (${d.holiday})` : ''}`}>
                        <div className="font-semibold">{Number(d.date.slice(8))}</div>
                        <div className="leading-tight">{d.status === 'holiday' ? d.holiday : STATUS[d.status][0]}</div>
                      </div>
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-2 mt-3">{Object.values(STATUS).map(([label, cls]) => <span key={label} className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${cls}`}>{label}</span>)}</div>
                </div>
              </>
            )}
          </div>
        </main>
      </div>
      {generating && <GenerateAvailabilityDialog interviewers={interviewers} onClose={() => setGenerating(false)} onDone={(g) => {
        setGenerating(false);
        const t = g.by_type;
        setNotice(`Generated ${g.windows_created} unavailability windows for ${g.interviewers} interviewers (${g.pto_days_assigned} PTO days, ${g.forced_days_assigned} forced days${g.blocked_weekday ? `, ${g.blocked_days} ${g.blocked_weekday}s with nobody available` : ''}) from ${g.period.from} to ${g.period.to}. Average availability per working day: Engineering ${t.Engineering.average_availability_pct ?? '—'}%, Non-Engineering ${t['Non-Engineering'].average_availability_pct ?? '—'}%.${g.windows_replaced ? ` ${g.windows_replaced} earlier entries in those weeks were replaced.` : ''}`);
        loadSelected();
      }} />}
      {editing && selected && <WindowForm interviewer={selected} initial={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); loadSelected(); }} />}
    </div>
  );
}

export default InterviewerAvailability;
