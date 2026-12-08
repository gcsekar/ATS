import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';

// Pieces shared by the Dashboard (requisition) page and the Run Analysis page.

export const TONE = {
  ok: 'bg-green-500/15 text-green-700 dark:text-green-400',
  warn: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  bad: 'bg-red-500/15 text-red-700 dark:text-red-400',
  neutral: 'bg-gray-500/15 text-gray-600 dark:text-gray-300',
};
export const TRUST_TONE = { High: 'ok', Medium: 'warn', 'Review needed': 'bad', 'Not checked': 'neutral', 'Not judged': 'neutral' };

export const card = 'bg-white dark:bg-gray-800 shadow-xs rounded-xl border border-gray-200 dark:border-gray-700/60';
export const h2 = 'text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-2';
export const sub = 'text-xs text-gray-500 dark:text-gray-400';

export const Pill = ({ tone = 'neutral', className = '', children }) => <span className={`inline-flex items-center justify-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ${TONE[tone]} ${className}`}>{children}</span>;
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const when = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'never');
export const pctText = (v) => (v === null || v === undefined ? '—' : `${v}%`);
export const usdText = (v) => (v === null || v === undefined ? '—' : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);

export async function api(path, options) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error || `Request failed (${res.status})`), { details: data?.details });
  return data;
}

export function TrustBadge({ trust, onClick, rect = false }) {
  const label = `Trust: ${trust.level}`;
  const body = <><span className="font-semibold">{label}</span><span className={rect ? '' : 'hidden sm:inline'}>{' · '}{trust.reason}</span></>;
  const cls = `${rect ? 'block w-full rounded-lg px-4 py-2.5' : 'rounded-lg px-3 py-1.5 max-w-xl'} text-sm text-left ${TONE[TRUST_TONE[trust.level]]}`;
  return onClick
    ? <button type="button" className={`${cls} hover:opacity-80`} onClick={onClick} aria-label={`${label}. ${trust.reason} Open validation details`}>{body}</button>
    : <span className={cls}>{body}</span>;
}

export function Stat({ label, value, note, tone }) {
  return (
    <div className={`${card} p-3`}>
      <div className={h2}>{label}</div>
      <div className={`text-2xl font-bold ${tone === 'bad' ? 'text-red-600' : 'text-gray-800 dark:text-gray-100'}`}>{value}</div>
      <div className={sub}>{note}</div>
    </div>
  );
}

// ---------- Candidate hover (KAN-44): any CAND-nnnn in the text shows that candidate's details on hover or focus ----------

const candCache = new Map(); // id -> Promise of the candidate detail, so a candidate is fetched once
const candKey = (id) => (/^\d+$/.test(String(id)) ? `CAND-${String(id).padStart(4, '0')}` : String(id).toUpperCase());
const fetchCandidate = (id) => {
  const k = candKey(id);
  if (!candCache.has(k)) candCache.set(k, api(`/api/candidates/${encodeURIComponent(k)}`).catch((e) => { candCache.delete(k); throw e; }));
  return candCache.get(k);
};
const shortDate = (iso) => (iso ? new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '—');

function CandidateCard({ c, error }) {
  if (error) return <div className="text-red-600">{error}</div>;
  if (!c) return <div className="text-gray-500">Loading candidate…</div>;
  const last = c.history?.length ? c.history[c.history.length - 1] : null;
  const row = (k, v) => v ? <div className="grid grid-cols-[6.5rem_1fr] gap-2"><dt className="text-gray-500 dark:text-gray-400">{k}</dt><dd className="text-gray-800 dark:text-gray-100">{v}</dd></div> : null;
  return (
    <>
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="font-semibold text-gray-800 dark:text-gray-100">{c.name} <span className="font-normal text-gray-500 dark:text-gray-400">· {c.candidate_id}</span></div>
        <Pill tone={c.status === 'Rejected' ? 'bad' : 'ok'}>{c.status}</Pill>
      </div>
      <dl className="space-y-1">
        {row('Requisition', c.req_id)}
        {row('Current stage', c.stage)}
        {row('In stage since', shortDate(c.stage_entered_at))}
        {row('Applied', shortDate(c.applied_at))}
        {row('Source', c.source_channel)}
        {c.rejection && row('Rejected', `${c.rejection.reason_label ?? c.rejection.reason_code} at ${c.rejection.stage}`)}
        {last && !c.rejection && last.feedback && row('Latest feedback', last.feedback)}
        {row('Stages so far', c.history?.length ? c.history.map((h) => h.stage).join(' → ') : null)}
      </dl>
      {c.skill_desc && <p className="mt-2 text-gray-600 dark:text-gray-300 line-clamp-4">{c.skill_desc}</p>}
    </>
  );
}

const POP_W = 352, GAP = 6, MARGIN = 8;

function HoverLink({ noun, label, load, Card, onActivate, children }) {
  const ref = useRef(null);
  const popRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const [c, setC] = useState(null);
  const [error, setError] = useState('');
  const show = () => {
    setOpen(true);
    if (!c) load().then(setC).catch((e) => setError(/not found/i.test(e.message) ? `${label} was not found.` : e.message));
  };

  // Place the popup from its real size: below the link when it fits, else above, else beside; always inside the window.
  const place = () => {
    if (!ref.current || !popRef.current) return;
    const a = ref.current.getBoundingClientRect();
    const w = Math.min(POP_W, window.innerWidth - 2 * MARGIN);
    const h = popRef.current.offsetHeight;
    const vw = window.innerWidth, vh = window.innerHeight;
    const left = Math.max(MARGIN, Math.min(a.left, vw - w - MARGIN));
    let top;
    if (a.bottom + GAP + h <= vh - MARGIN) top = a.bottom + GAP;
    else if (a.top - GAP - h >= MARGIN) top = a.top - GAP - h;
    else top = Math.max(MARGIN, Math.min(a.top, vh - h - MARGIN));
    setPos((p) => (p && p.left === left && p.top === top && p.w === w ? p : { left, top, w }));
  };
  useLayoutEffect(() => {
    if (!open) { setPos(null); return undefined; }
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  }, [open, c, error]);

  return (
    <>
      <span ref={ref} tabIndex={0} role="link" aria-label={`${noun} ${label}: details on hover, press Enter to open in Sourcing Flow`} aria-expanded={open}
        className="cursor-pointer text-violet-600 dark:text-violet-400 underline decoration-dotted underline-offset-2 hover:decoration-solid focus:outline-none focus-visible:ring-2 ring-violet-500 rounded-sm"
        onMouseEnter={show} onMouseLeave={() => setOpen(false)} onFocus={show} onBlur={() => setOpen(false)}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen(false); onActivate(); }}
        onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); else if (e.key === 'Enter') { e.preventDefault(); setOpen(false); onActivate(); } }}>{children ?? label}</span>
      {open && createPortal(
        <div ref={popRef} role="tooltip"
          style={{ position: 'fixed', left: pos?.left ?? 0, top: pos?.top ?? 0, width: pos?.w ?? POP_W, maxWidth: `calc(100vw - ${2 * MARGIN}px)`, maxHeight: `calc(100vh - ${2 * MARGIN}px)`, overflowY: 'auto', zIndex: 2147483000, visibility: pos ? 'visible' : 'hidden' }}
          className="pointer-events-none rounded-xl border border-gray-200 dark:border-gray-700/60 bg-white dark:bg-gray-800 shadow-lg p-3 text-xs font-normal normal-case tracking-normal whitespace-normal text-left">
          <Card c={c} error={error} />
        </div>, document.body)}
    </>
  );
}

// Clicking a link opens that requisition in the Sourcing Flow view (a candidate opens the requisition it belongs to).
const flowUrl = (reqId) => `/sourcing/flow?req=${encodeURIComponent(reqKey(reqId))}`;

export function CandidateLink({ id, children }) {
  const navigate = useNavigate();
  const open = () => fetchCandidate(id).then((c) => c?.req_id && navigate(flowUrl(c.req_id))).catch(() => {});
  return <HoverLink noun="Candidate" label={candKey(id)} load={() => fetchCandidate(id)} Card={CandidateCard} onActivate={open}>{children}</HoverLink>;
}

// ---------- Requisition hover: any REQ-nnnn in the text shows that requisition's details on hover or focus ----------

const reqCache = new Map();
const reqKey = (id) => (/^\d+$/.test(String(id)) ? `REQ-${String(id).padStart(4, '0')}` : String(id).toUpperCase());
const fetchRequisition = (id) => {
  const k = reqKey(id);
  if (!reqCache.has(k)) reqCache.set(k, api(`/api/requisitions/${encodeURIComponent(k)}`).catch((e) => { reqCache.delete(k); throw e; }));
  return reqCache.get(k);
};

function RequisitionCard({ c, error }) {
  if (error) return <div className="text-red-600">{error}</div>;
  if (!c) return <div className="text-gray-500">Loading requisition…</div>;
  const row = (k, v) => v ? <div className="grid grid-cols-[6.5rem_1fr] gap-2"><dt className="text-gray-500 dark:text-gray-400">{k}</dt><dd className="text-gray-800 dark:text-gray-100">{v}</dd></div> : null;
  return (
    <>
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="font-semibold text-gray-800 dark:text-gray-100">{c.title} <span className="font-normal text-gray-500 dark:text-gray-400">· {c.req_id}</span></div>
        <Pill tone={c.status === 'Canceled' ? 'bad' : c.status === 'Fulfilled' ? 'ok' : 'neutral'}>{c.status}</Pill>
      </div>
      <dl className="space-y-1">
        {row('Role family', c.role_family)}
        {row('Level', c.level)}
        {row('Opened', shortDate(c.opened_at))}
        {row('Target close', c.target_close_days ? `${c.target_close_days} days` : null)}
        {row('Roles to fill', c.num_roles)}
        {row('JD quality', c.jd_quality)}
      </dl>
      {c.skill_desc && <p className="mt-2 text-gray-600 dark:text-gray-300 line-clamp-4">{c.skill_desc}</p>}
    </>
  );
}

export function RequisitionLink({ id, children }) {
  const navigate = useNavigate();
  return <HoverLink noun="Requisition" label={reqKey(id)} load={() => fetchRequisition(id)} Card={RequisitionCard} onActivate={() => navigate(flowUrl(id))}>{children}</HoverLink>;
}

// Text with every candidate and requisition id turned into a hover link.
// "CAND-10098, 10111, 10094 and 10093": the ids after the first are written without the prefix, so a list of bare numbers of the same
// length that follows a CAND-/REQ- id (separated by commas, "and" or "/") is linked too.
const ID_LIST = /\b((?:CAND|REQ)-)(\d{3,6})\b((?:(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s*\/\s*)\d{3,6}\b)*)/gi;
const link = (prefix, num, key) => (/^REQ/i.test(prefix) ? <RequisitionLink key={key} id={`${prefix}${num}`} /> : <CandidateLink key={key} id={`${prefix}${num}`} />);

export function Linkified({ text }) {
  if (typeof text !== 'string' || !text) return text ?? null;
  const out = [];
  let last = 0, n = 0;
  for (const m of text.matchAll(ID_LIST)) {
    const [whole, prefix, num, tail] = m;
    out.push(text.slice(last, m.index));
    out.push(link(prefix, num, n++));
    // keep the separators as text; link each following number only while it has the same length as the first id
    const parts = tail.split(/(\d{3,6})/);
    let stop = false;
    parts.forEach((part, i) => {
      if (i % 2 === 1 && !stop && part.length === num.length) { out.push(link(prefix, part, n++)); }
      else if (i % 2 === 1) { stop = true; out.push(part); }
      else out.push(part);
    });
    last = m.index + whole.length;
  }
  out.push(text.slice(last));
  return out.map((x, i) => (typeof x === 'string' ? <React.Fragment key={`t${i}`}>{x}</React.Fragment> : x));
}
