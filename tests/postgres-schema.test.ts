import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import pg from 'pg';
import { PostgresStore, schemaBatch } from '../src/postgres-store';
import { SCHEMA } from '../src/sql-store';
import { EVENT_RETENTION_MS } from '../src/store';
import { POSTGRES_URL } from './helpers';

const TABLES = ['calls', 'text_claims', 'daily_counts', 'opt_outs', 'replies', 'alerts', 'seen_events'];

describe('the schema batch', () => {
  test('it takes the lock first and holds it for the whole batch, then creates every table and index', () => {
    const statements = schemaBatch(new Date('2026-12-04T12:00:00Z')).split(';\n');
    assert.match(statements[0] as string, /^SELECT pg_advisory_xact_lock\(\d+\)$/);
    for (const statement of SCHEMA) assert.ok(statements.includes(statement), `missing: ${statement.slice(0, 60)}`);
    assert.ok(statements.includes('ALTER TABLE calls ADD COLUMN IF NOT EXISTS text_counted_day TEXT'));
    assert.equal(statements.length, SCHEMA.length + 3);
  });

  test('every statement is idempotent and none opens a transaction of its own', () => {
    const batch = schemaBatch();
    for (const statement of SCHEMA) assert.match(statement, /IF NOT EXISTS/);
    assert.match(batch, /ALTER TABLE calls ADD COLUMN IF NOT EXISTS text_counted_day TEXT/);
    assert.doesNotMatch(batch, /\b(BEGIN|COMMIT|ROLLBACK)\b/i);
  });

  test('the same request removes old event ids, with a cutoff that is a date and not user input', () => {
    const cutoff = new Date(Date.parse('2026-12-04T12:00:00Z') - EVENT_RETENTION_MS).toISOString();
    assert.ok(schemaBatch(new Date('2026-12-04T12:00:00Z')).endsWith(`DELETE FROM seen_events WHERE seen_at < '${cutoff}'`));
  });
});

const onPostgres = { skip: !POSTGRES_URL };

describe('creating the tables on Postgres', () => {
  async function dropAll() {
    const pool = new pg.Pool({ connectionString: POSTGRES_URL, max: 1 });
    try {
      await pool.query(`DROP TABLE IF EXISTS ${TABLES.join(', ')}`);
    } finally {
      await pool.end();
    }
  }

  async function tablesPresent(): Promise<string[]> {
    const pool = new pg.Pool({ connectionString: POSTGRES_URL, max: 1 });
    try {
      const { rows } = await pool.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ANY($1)`, [TABLES]);
      return rows.map((r) => r.table_name).sort();
    } finally {
      await pool.end();
    }
  }

  test('twenty cold starts that create the tables at the same moment all succeed', onPostgres, async () => {
    await dropAll();
    const stores = await Promise.all(Array.from({ length: 20 }, () => PostgresStore.connect(POSTGRES_URL, { serverless: true })));
    try {
      assert.deepEqual(await tablesPresent(), [...TABLES].sort());
    } finally {
      await Promise.all(stores.map((s) => s.close()));
    }
  });

  test('connecting again to a database that already has the tables changes nothing', onPostgres, async () => {
    const first = await PostgresStore.connect(POSTGRES_URL);
    await first.saveDecision({ id: 'call_9f2ab000-0000-4000-8000-0000000007aa', number: '+14155550100', direction: 'inbound', caller: '+14155550142', callerKind: 'number', decision: 'ring', answer: '{}', state: 'ringing', missReason: null, receivedAt: new Date().toISOString() });
    const second = await PostgresStore.connect(POSTGRES_URL);
    try {
      assert.equal((await second.getCall('call_9f2ab000-0000-4000-8000-0000000007aa'))?.caller, '+14155550142');
    } finally {
      await first.close();
      await second.close();
    }
  });

  test('a serverless instance keeps a small pool and a normal one keeps its usual size', onPostgres, async () => {
    const small = await PostgresStore.connect(POSTGRES_URL, { serverless: true });
    const usual = await PostgresStore.connect(POSTGRES_URL);
    try {
      assert.equal((small as unknown as { pool: pg.Pool & { options: { max: number } } }).pool.options.max, 3);
      assert.equal((usual as unknown as { pool: pg.Pool & { options: { max: number } } }).pool.options.max, 5);
    } finally {
      await small.close();
      await usual.close();
    }
  });

  test('a start that cannot connect rejects, so the next request tries again', async () => {
    await assert.rejects(PostgresStore.connect('postgres://nobody@127.0.0.1:1/none', { serverless: true }));
  });
});
