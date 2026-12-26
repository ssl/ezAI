import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { ezaiHome } from './config.ts';

export type DB = DatabaseSync;

export function openDb(file = join(ezaiHome(), 'ezai.db')): DB {
  const db = new DatabaseSync(file);
  // before the first write: sqlite gives its -wal and -shm files the mode of the database
  for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
  // NORMAL: a commit no longer waits for the disk, which on a busy one held up everything. A crash of ezAI loses nothing; a power cut may lose the last moments
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  db.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  return db;
}

/** sqlite hands back untyped records, so this is the one place a row gets its type: `Row` must mirror the selected columns. */
export function rows<Row>(db: DB, sql: string, ...args: SQLInputValue[]): Row[] {
  return db.prepare(sql).all(...args) as unknown as Row[];
}

/** Like `rows`, for a query that gives one row or none. */
export function row<Row>(db: DB, sql: string, ...args: SQLInputValue[]): Row | undefined {
  return rows<Row>(db, sql, ...args)[0];
}

/** Only the given names are looked up, so migrations from a newer version (after a rolled-back update) are left alone. Migrations must be additive for that reason. */
export function migrate(db: DB, migrations: Array<{ name: string; sql: string }>): void {
  const has = db.prepare('SELECT 1 FROM _migrations WHERE name = ?');
  const add = db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)');
  for (const m of migrations) {
    if (has.get(m.name)) continue;
    db.exec('BEGIN');
    try {
      db.exec(m.sql);
      add.run(m.name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}
