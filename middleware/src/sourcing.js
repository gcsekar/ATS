import { db } from './db.js';
import { LEVELS, ValidationError } from './requisitions.js';

export const CATEGORIES = ['Job Board', 'Platform', 'Agency'];
export const ROLE_FAMILIES = ['Engineering', 'Non-Engineering', 'Both'];
const LEVEL_VALUES = LEVELS.map((l) => l.value);

const levelsOf = db.prepare('SELECT level FROM sourcing_channel_levels WHERE channel_id = ?');
const toApi = (r) => r && {
  id: r.id,
  name: r.name,
  category: r.category,
  role_family: r.role_family,
  description: r.description,
  // returned in the canonical level order
  levels: LEVEL_VALUES.filter((v) => levelsOf.all(r.id).some((l) => l.level === v)),
};

export const options = () => ({ categories: CATEGORIES, role_families: ROLE_FAMILIES, levels: LEVELS });

export const list = () => db.prepare('SELECT * FROM sourcing_channels ORDER BY role_family, name').all().map(toApi);
export const get = (id) => toApi(db.prepare('SELECT * FROM sourcing_channels WHERE id = ?').get(Number(id)));

export function validate(body = {}) {
  const errors = {};
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) errors.name = 'name is required';
  else if (name.length > 100) errors.name = 'name must be at most 100 characters';
  if (!CATEGORIES.includes(body.category)) errors.category = `category must be one of: ${CATEGORIES.join(', ')}`;
  if (!ROLE_FAMILIES.includes(body.role_family)) errors.role_family = `role_family must be one of: ${ROLE_FAMILIES.join(', ')}`;
  const levels = body.levels ?? [];
  if (!Array.isArray(levels) || levels.some((l) => !LEVEL_VALUES.includes(l))) errors.levels = 'levels must be a list of valid levels';
  else if (levels.length === 0) errors.levels = 'select at least one suitable level';
  const description = body.description === undefined ? '' : body.description;
  if (typeof description !== 'string') errors.description = 'description must be text';
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return { name, category: body.category, role_family: body.role_family, levels: [...new Set(levels)], description: description.trim() };
}

function writeLevels(id, levels) {
  db.prepare('DELETE FROM sourcing_channel_levels WHERE channel_id = ?').run(id);
  const ins = db.prepare('INSERT INTO sourcing_channel_levels (channel_id, level) VALUES (?, ?)');
  levels.forEach((l) => ins.run(id, l));
}

const tx = (fn) => {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
};

const dupCheck = (name, exceptId = 0) => {
  if (db.prepare('SELECT 1 FROM sourcing_channels WHERE name = ? AND id != ?').get(name, exceptId)) {
    throw new ValidationError({ name: 'A channel with this name already exists' });
  }
};

export function create(body) {
  const v = validate(body);
  dupCheck(v.name);
  return tx(() => {
    const r = db.prepare('INSERT INTO sourcing_channels (name, category, role_family, description) VALUES (?, ?, ?, ?)')
      .run(v.name, v.category, v.role_family, v.description);
    const id = Number(r.lastInsertRowid);
    writeLevels(id, v.levels);
    return get(id);
  });
}

export function update(id, body) {
  if (!get(id)) return null;
  const v = validate(body);
  dupCheck(v.name, Number(id));
  return tx(() => {
    db.prepare('UPDATE sourcing_channels SET name = ?, category = ?, role_family = ?, description = ? WHERE id = ?')
      .run(v.name, v.category, v.role_family, v.description, Number(id));
    writeLevels(Number(id), v.levels);
    return get(id);
  });
}

export function remove(id) {
  if (!get(id)) return false;
  db.prepare('DELETE FROM sourcing_channel_levels WHERE channel_id = ?').run(Number(id));
  db.prepare('DELETE FROM sourcing_channels WHERE id = ?').run(Number(id));
  return true;
}

// Starter data (from KAN-11) so the page isn't empty on first use. Level suitability is an
// editable starting guess. Seeded only when the table has never held any channels.
const L = LEVEL_VALUES;
const ALL = L, EARLY = L.slice(0, 2), MID = L.slice(0, 3), SENIOR = L.slice(2), LEAD = L.slice(3);
const SEED = [
  ['Dice', 'Job Board', 'Engineering', ALL, 'Technology, engineering and cybersecurity job board with strong resume database filtering.'],
  ['Wellfound', 'Platform', 'Engineering', ALL, 'Formerly AngelList Talent. Software engineers, product managers and designers interested in startups.'],
  ['Built In', 'Job Board', 'Engineering', ALL, 'Local tech hubs (Chicago, Austin, NYC) with employer branding.'],
  ['GitHub & Stack Overflow', 'Platform', 'Engineering', ALL, 'Passive sourcing: open-source contributions and technical problem-solving.'],
  ['Hired', 'Platform', 'Engineering', MID, 'Reverse marketplace; pre-vetted tech talent with upfront salary details.'],
  ['Indeed', 'Job Board', 'Non-Engineering', ALL, 'Highest-volume general job board: admin, customer service, retail, logistics, healthcare.'],
  ['ZipRecruiter', 'Job Board', 'Non-Engineering', MID, 'AI matching across many boards: operations, sales and skilled trades.'],
  ['Snagajob', 'Job Board', 'Non-Engineering', EARLY, 'Hourly, shift-based and hospitality workers.'],
  ['Handshake', 'Platform', 'Non-Engineering', L.slice(0, 1), 'Early-career, entry-level and internship talent from universities.'],
  ['Craigslist & Local Facebook Groups', 'Platform', 'Non-Engineering', EARLY, 'Fast, low-cost local blue-collar, warehouse and service roles.'],
  ['LinkedIn Recruiter', 'Platform', 'Both', ALL, 'Active and passive sourcing across corporate, executive and mid-to-senior tech roles.'],
  ['Glassdoor', 'Job Board', 'Both', ALL, 'Job postings paired with company reviews.'],
  ['Robert Half', 'Agency', 'Both', MID, 'Finance, accounting, administrative and IT contract or permanent placements.'],
  ['TEKsystems', 'Agency', 'Engineering', ALL, 'IT infrastructure, software development and enterprise tech staffing.'],
  ['Toptal', 'Agency', 'Engineering', SENIOR, 'Vetted, top-tier freelance developers, designers and finance experts.'],
  ['Randstad', 'Agency', 'Non-Engineering', EARLY, 'Manufacturing, logistics, administrative and high-volume general staffing.'],
  ['Korn Ferry', 'Agency', 'Both', LEAD, 'Executive and professional search, leadership roles and RPO.'],
  ['Insight Global', 'Agency', 'Both', ALL, 'Rapid scaling for IT, healthcare and corporate operations teams.'],
];

const seeded = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sourcing_seeded'").get();
if (!seeded) {
  db.exec('CREATE TABLE sourcing_seeded (done INTEGER)');
  if (list().length === 0) SEED.forEach(([name, category, role_family, levels, description]) => create({ name, category, role_family, levels, description }));
}
