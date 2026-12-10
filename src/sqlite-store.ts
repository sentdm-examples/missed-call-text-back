import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { type Db, SCHEMA, SqlStore } from './sql-store';
import { EVENT_RETENTION_MS } from './store';

class SqliteDb implements Db {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly handle: DatabaseSync) {}

  private exclusive<T>(work: () => Promise<T> | T): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private direct(handle: DatabaseSync): Db {
    const call = (sql: string, params: unknown[] = []) => handle.prepare(sql).all(...(params as SQLInputValue[]));
    return {
      run: async (sql, params = []) => Number(handle.prepare(sql).run(...(params as SQLInputValue[])).changes),
      all: async <T>(sql: string, params: unknown[] = []) => call(sql, params) as unknown as T[],
      tx: async (work) => work(this.direct(handle)),
      close: async () => undefined,
    };
  }

  run(sql: string, params: unknown[] = []): Promise<number> {
    return this.exclusive(() => this.direct(this.handle).run(sql, params));
  }

  all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.exclusive(() => this.direct(this.handle).all<T>(sql, params));
  }

  tx<T>(work: (db: Db) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      this.handle.exec('BEGIN IMMEDIATE');
      try {
        const result = await work(this.direct(this.handle));
        this.handle.exec('COMMIT');
        return result;
      } catch (err) {
        this.handle.exec('ROLLBACK');
        throw err;
      }
    });
  }

  close(): Promise<void> {
    return this.exclusive(() => this.handle.close());
  }
}

export class SqliteStore extends SqlStore {
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    const handle = new DatabaseSync(path);
    handle.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    for (const statement of SCHEMA) handle.exec(statement);
    const columns = handle.prepare('PRAGMA table_info(calls)').all() as { name: string }[];
    if (!columns.some((c) => c.name === 'text_counted_day')) {
      handle.exec('ALTER TABLE calls ADD COLUMN text_counted_day TEXT');
    }
    handle.prepare('DELETE FROM seen_events WHERE seen_at < ?').run(new Date(Date.now() - EVENT_RETENTION_MS).toISOString());
    super(new SqliteDb(handle));
  }
}
