// Interview times are Pacific wall-clock times (PST) in 30-minute steps from 8:00 AM to 5:00 PM (the working day).
export const label12 = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
export const TIMES = Array.from({ length: 19 }, (_, i) => { const mins = 8 * 60 + i * 30; return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`; });
