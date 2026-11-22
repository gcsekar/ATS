import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.DB_PATH || resolve(here, '../data/ats.db');
if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);

db.exec(`
  CREATE TABLE IF NOT EXISTS requisitions (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    title             TEXT    NOT NULL,
    skill_desc        TEXT    NOT NULL,
    role_family       TEXT    NOT NULL CHECK (role_family IN ('Engineering','Non-Engineering')),
    level             TEXT    NOT NULL,
    opened_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    status            TEXT    NOT NULL DEFAULT 'New' CHECK (status IN ('New','In-Progress','Canceled','Fulfilled')),
    target_close_days INTEGER NOT NULL CHECK (target_close_days > 0),
    num_roles         INTEGER NOT NULL DEFAULT 1 CHECK (num_roles > 0)
  );
`);
// Migration for databases created before num_roles existed.
if (!db.prepare('PRAGMA table_info(requisitions)').all().some((c) => c.name === 'num_roles')) {
  db.exec('ALTER TABLE requisitions ADD COLUMN num_roles INTEGER NOT NULL DEFAULT 1 CHECK (num_roles > 0)');
}

// Sourcing SLA steps. parent_id NULL = main-flow step; otherwise a sub-step branching from the parent.
db.exec(`
  CREATE TABLE IF NOT EXISTS sla_steps (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id INTEGER REFERENCES sla_steps(id) ON DELETE CASCADE,
    position  INTEGER NOT NULL,
    name      TEXT    NOT NULL,
    sla_days  INTEGER NOT NULL CHECK (sla_days > 0)
  );
`);
