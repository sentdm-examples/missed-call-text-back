import pg from 'pg';
import { type Db, SCHEMA, SqlStore } from './sql-store';
import { EVENT_RETENTION_MS } from './store';

const numbered = (sql: string) => {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
};

class PgDb implements Db {
  constructor(
    private readonly target: pg.Pool | pg.PoolClient,
    private readonly pool: pg.Pool,
    private readonly owner: boolean,
  ) {}

  async run(sql: string, params: unknown[] = []): Promise<number> {
    return (await this.target.query(numbered(sql), params)).rowCount ?? 0;
  }

  async all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.target.query(numbered(sql), params)).rows as T[];
  }

  async tx<T>(work: (db: Db) => Promise<T>): Promise<T> {
    if (!this.owner) return work(this);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(new PgDb(client, this.pool, false));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/** The same number on every instance, so that first requests wait for one another while the tables are made. */
const SCHEMA_LOCK = 7_291_034;

/**
 * All schema statements in one request. A request with several statements runs as one transaction, and the
 * transaction lock makes concurrent first requests wait, because two CREATE TABLE IF NOT EXISTS for the same
 * table can fail with a duplicate key error in the Postgres catalog when they run at the same moment.
 */
export function schemaBatch(now: Date = new Date()): string {
  const cutoff = new Date(now.getTime() - EVENT_RETENTION_MS).toISOString();
  return [
    `SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`,
    ...SCHEMA,
    'ALTER TABLE calls ADD COLUMN IF NOT EXISTS text_counted_day TEXT',
    `DELETE FROM seen_events WHERE seen_at < '${cutoff}'`,
  ].join(';\n');
}

export class PostgresStore extends SqlStore {
  private constructor(
    db: Db,
    private readonly pool: pg.Pool,
  ) {
    super(db);
  }

  /** A serverless instance keeps a small pool, because every instance holds its own connections. */
  static async connect(url: string, options: { serverless?: boolean } = {}): Promise<PostgresStore> {
    const plain = /sslmode=disable/.test(url) || /@(localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal)[:/]/.test(url);
    const pool = new pg.Pool({
      connectionString: url,
      max: options.serverless ? 3 : 5,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 10_000,
      ...(plain ? {} : { ssl: { rejectUnauthorized: false } }),
    });
    if (options.serverless) (await import('@vercel/functions')).attachDatabasePool(pool);
    const store = new PostgresStore(new PgDb(pool, pool, true), pool);
    try {
      await store.init();
    } catch (err) {
      await pool.end().catch(() => undefined);
      throw err;
    }
    return store;
  }

  override async init(): Promise<this> {
    await this.pool.query(schemaBatch());
    return this;
  }
}
