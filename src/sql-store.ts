import { randomUUID } from 'node:crypto';
import {
  type Alert,
  type AlertRow,
  type Call,
  type CallCounts,
  type CallPatch,
  type CallState,
  type CallRow,
  type ClaimInput,
  type ClaimResult,
  type Direction,
  EVENT_RETENTION_MS,
  type NewCall,
  type OptOut,
  type Reply,
  type ReplyRow,
  type ReplyStatus,
  type Store,
  type TextStatus,
  toAlert,
  toCall,
  toReply,
} from './store';

/** Text statuses the dashboard counts as a failed text. */
const FAILED_TEXT = "'failed', 'blocked', 'filtered'";

export interface Db {
  run(sql: string, params?: unknown[]): Promise<number>;
  all<T>(sql: string, params?: unknown[]): Promise<T[]>;
  tx<T>(work: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS calls (
    id TEXT PRIMARY KEY,
    number TEXT NOT NULL,
    direction TEXT NOT NULL,
    caller TEXT,
    caller_kind TEXT NOT NULL,
    decision TEXT NOT NULL,
    answer TEXT,
    state TEXT NOT NULL,
    miss_reason TEXT,
    failure_reason TEXT,
    duration_seconds INTEGER,
    answered_at TEXT,
    ended_at TEXT,
    received_at TEXT NOT NULL,
    checked_at TEXT,
    note TEXT,
    attempts INTEGER NOT NULL DEFAULT 1,
    text_status TEXT NOT NULL DEFAULT 'none',
    text_skip_reason TEXT,
    text_message_id TEXT,
    text_channel TEXT,
    text_reason TEXT,
    text_send_at TEXT,
    text_updated_at TEXT,
    text_attempts INTEGER NOT NULL DEFAULT 0,
    text_counted_day TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS calls_caller ON calls (caller)',
  'CREATE INDEX IF NOT EXISTS calls_received ON calls (received_at)',
  'CREATE INDEX IF NOT EXISTS calls_message ON calls (text_message_id)',
  'CREATE TABLE IF NOT EXISTS text_claims (caller TEXT PRIMARY KEY, call_id TEXT NOT NULL, claimed_at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS daily_counts (day TEXT PRIMARY KEY, count INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS opt_outs (phone TEXT PRIMARY KEY, source TEXT NOT NULL, at TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS replies (
    id TEXT PRIMARY KEY,
    caller TEXT NOT NULL,
    call_id TEXT,
    text TEXT NOT NULL,
    channel TEXT,
    kind TEXT NOT NULL,
    keyword TEXT,
    status TEXT NOT NULL,
    message_id TEXT UNIQUE,
    received_at TEXT NOT NULL,
    handled_at TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS replies_caller ON replies (caller)',
  `CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    next_at TEXT NOT NULL,
    sent_at TEXT,
    last_error TEXT
  )`,
  'CREATE TABLE IF NOT EXISTS seen_events (id TEXT PRIMARY KEY, seen_at TEXT)',
];

const RANK: Record<string, number> = {
  none: 0,
  skipped: 0,
  pending: 1,
  sending: 2,
  scheduled: 3,
  queued: 4,
  processed: 4,
  routed: 5,
  sent: 6,
  delivered: 7,
  read: 8,
  failed: 9,
  blocked: 9,
  filtered: 9,
  cancelled: 9,
};

const rankCase = (column: string) => `CASE ${column} ${Object.entries(RANK).map(([name, rank]) => `WHEN '${name}' THEN ${rank}`).join(' ')} ELSE 0 END`;
const FAILURES = new Set(['failed', 'blocked', 'filtered']);
const COLUMN: Record<keyof CallPatch, string> = {
  state: 'state',
  missReason: 'miss_reason',
  failureReason: 'failure_reason',
  durationSeconds: 'duration_seconds',
  answeredAt: 'answered_at',
  endedAt: 'ended_at',
  checkedAt: 'checked_at',
  note: 'note',
  caller: 'caller',
  callerKind: 'caller_kind',
  textSkipReason: 'text_skip_reason',
  textStatus: 'text_status',
};

function patchSql(patch: CallPatch): { set: string; values: unknown[] } {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as [keyof CallPatch, unknown][];
  return { set: entries.map(([key]) => `${COLUMN[key]} = ?`).join(', '), values: entries.map(([, value]) => value) };
}

export class SqlStore implements Store {
  constructor(protected readonly db: Db) {}

  async init(): Promise<this> {
    for (const statement of SCHEMA) await this.db.run(statement);
    await this.db.run('DELETE FROM seen_events WHERE seen_at < ?', [new Date(Date.now() - EVENT_RETENTION_MS).toISOString()]);
    return this;
  }

  private async one<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.db.all<T>(sql, params))[0];
  }

  async saveDecision(input: NewCall): Promise<Call> {
    const inserted = await this.db.run(
      `INSERT INTO calls (id, number, direction, caller, caller_kind, decision, answer, state, miss_reason, received_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT (id) DO NOTHING`,
      [input.id, input.number, input.direction, input.caller, input.callerKind, input.decision, input.answer, input.state, input.missReason ?? null, input.receivedAt],
    );
    if (inserted === 0) {
      await this.db.run('UPDATE calls SET attempts = attempts + 1 WHERE id = ?', [input.id]);
      await this.db.run(
        `UPDATE calls SET decision = ?, answer = ?, direction = ?, caller_kind = ?, caller = COALESCE(caller, ?),
         miss_reason = CASE WHEN state = 'ringing' THEN COALESCE(miss_reason, ?) ELSE miss_reason END,
         state = CASE WHEN state = 'ringing' THEN ? ELSE state END
         WHERE id = ? AND answer IS NULL`,
        [input.decision, input.answer, input.direction, input.callerKind, input.caller, input.missReason ?? null, input.state, input.id],
      );
    }
    return (await this.getCall(input.id))!;
  }

  async touchCall(input: { id: string; number: string; direction: Direction; caller: string | null; callerKind: string; state: CallState; receivedAt: string }): Promise<Call> {
    await this.db.run(
      `INSERT INTO calls (id, number, direction, caller, caller_kind, decision, state, received_at, attempts)
       VALUES (?, ?, ?, ?, ?, 'unknown', ?, ?, 0) ON CONFLICT (id) DO NOTHING`,
      [input.id, input.number, input.direction, input.caller, input.callerKind, input.state, input.receivedAt],
    );
    if (input.caller) await this.db.run('UPDATE calls SET caller = ?, caller_kind = ? WHERE id = ? AND caller IS NULL', [input.caller, input.callerKind, input.id]);
    return (await this.getCall(input.id))!;
  }

  async getCall(id: string): Promise<Call | undefined> {
    const row = await this.one<CallRow>('SELECT * FROM calls WHERE id = ?', [id]);
    return row && toCall(row);
  }

  async listCalls(limit: number): Promise<Call[]> {
    return (await this.db.all<CallRow>('SELECT * FROM calls ORDER BY received_at DESC, id DESC LIMIT ?', [limit])).map(toCall);
  }

  async callCounts(dayStart: string, dayEnd: string): Promise<CallCounts> {
    const today = await this.one<Record<keyof CallCounts['today'], number | string | null>>(
      `SELECT COUNT(*) AS calls,
         SUM(CASE WHEN state = 'missed' THEN 1 ELSE 0 END) AS missed,
         SUM(CASE WHEN state = 'ended' THEN 1 ELSE 0 END) AS answered,
         SUM(CASE WHEN text_message_id IS NOT NULL THEN 1 ELSE 0 END) AS texted,
         SUM(CASE WHEN text_status IN ('delivered', 'read') THEN 1 ELSE 0 END) AS delivered,
         SUM(CASE WHEN text_status IN (${FAILED_TEXT}) THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN text_status = 'skipped' THEN 1 ELSE 0 END) AS skipped
       FROM calls WHERE direction = 'inbound' AND received_at >= ? AND received_at < ?`,
      [dayStart, dayEnd],
    );
    const allTime = await this.one<{ failed: number | string }>(`SELECT COUNT(*) AS failed FROM calls WHERE direction = 'inbound' AND text_status IN (${FAILED_TEXT})`);
    // COUNT and SUM come back as strings from Postgres, and SUM is NULL when no row matches.
    const n = (value: number | string | null | undefined) => Number(value ?? 0);
    return {
      today: {
        calls: n(today?.calls),
        missed: n(today?.missed),
        answered: n(today?.answered),
        texted: n(today?.texted),
        delivered: n(today?.delivered),
        failed: n(today?.failed),
        skipped: n(today?.skipped),
      },
      failedAllTime: n(allTime?.failed),
    };
  }

  async callsFromCaller(caller: string, limit: number): Promise<Call[]> {
    return (await this.db.all<CallRow>('SELECT * FROM calls WHERE caller = ? ORDER BY received_at DESC, id DESC LIMIT ?', [caller, limit])).map(toCall);
  }

  async textsToRetract(caller: string): Promise<Call[]> {
    return (
      await this.db.all<CallRow>("SELECT * FROM calls WHERE caller = ? AND text_status IN ('scheduled', 'pending') ORDER BY received_at DESC, id DESC", [caller])
    ).map(toCall);
  }

  async updateCall(id: string, patch: CallPatch): Promise<void> {
    const { set, values } = patchSql(patch);
    if (set) await this.db.run(`UPDATE calls SET ${set} WHERE id = ?`, [...values, id]);
  }

  async settleCall(id: string, from: CallState[], patch: CallPatch): Promise<boolean> {
    const { set, values } = patchSql(patch);
    const marks = from.map(() => '?').join(', ');
    return (await this.db.run(`UPDATE calls SET ${set} WHERE id = ? AND state IN (${marks})`, [...values, id, ...from])) > 0;
  }

  async staleCalls(receivedBefore: string, checkedBefore: string, limit: number): Promise<Call[]> {
    return (
      await this.db.all<CallRow>(
        `SELECT * FROM calls WHERE direction = 'inbound' AND state IN ('ringing', 'answered') AND decision IN ('ring', 'unknown')
         AND received_at < ? AND (checked_at IS NULL OR checked_at < ?) ORDER BY received_at ASC LIMIT ?`,
        [receivedBefore, checkedBefore, limit],
      )
    ).map(toCall);
  }

  async unfinishedTexts(updatedBefore: string, limit: number): Promise<Call[]> {
    return (
      await this.db.all<CallRow>("SELECT * FROM calls WHERE text_status IN ('pending', 'sending') AND text_updated_at < ? ORDER BY text_updated_at ASC LIMIT ?", [updatedBefore, limit])
    ).map(toCall);
  }

  async openTexts(updatedBefore: string, dueBefore: string, limit: number): Promise<Call[]> {
    return (
      await this.db.all<CallRow>(
        `SELECT * FROM calls WHERE text_message_id IS NOT NULL AND (
           (text_status IN ('queued', 'processed', 'routed', 'sent') AND text_updated_at < ?)
           OR (text_status = 'scheduled' AND text_send_at < ? AND text_updated_at < ?)
         ) ORDER BY text_updated_at ASC LIMIT ?`,
        [updatedBefore, dueBefore, updatedBefore, limit],
      )
    ).map(toCall);
  }

  async missedWithoutText(receivedAfter: string, receivedBefore: string, limit: number): Promise<Call[]> {
    return (
      await this.db.all<CallRow>("SELECT * FROM calls WHERE direction = 'inbound' AND state = 'missed' AND text_status = 'none' AND received_at > ? AND received_at < ? ORDER BY received_at ASC LIMIT ?", [
        receivedAfter,
        receivedBefore,
        limit,
      ])
    ).map(toCall);
  }

  async claimText(input: ClaimInput): Promise<ClaimResult> {
    const now = input.now.toISOString();
    const cutoff = new Date(input.now.getTime() - input.windowMs).toISOString();
    return this.db.tx(async (db) => {
      const marked = await db.run(
        "UPDATE calls SET text_status = 'pending', text_counted_day = ?, text_updated_at = ?, text_skip_reason = NULL WHERE id = ? AND text_status = 'none'",
        [input.day, now, input.callId],
      );
      if (marked === 0) return 'already';
      const counted = await db.run(
        `INSERT INTO daily_counts (day, count) VALUES (?, 1)
         ON CONFLICT (day) DO UPDATE SET count = daily_counts.count + 1 WHERE daily_counts.count < ?`,
        [input.day, input.dailyCap],
      );
      if (counted === 0) throw new Rollback('cap');
      const claimed = await db.run(
        `INSERT INTO text_claims (caller, call_id, claimed_at) VALUES (?, ?, ?)
         ON CONFLICT (caller) DO UPDATE SET call_id = excluded.call_id, claimed_at = excluded.claimed_at WHERE text_claims.claimed_at <= ?`,
        [input.caller, input.callId, now, cutoff],
      );
      if (claimed === 0) throw new Rollback('window');
      return 'claimed';
    }).catch((err) => {
      if (err instanceof Rollback) return err.result;
      throw err;
    });
  }

  async skipText(callId: string, reason: string, at: Date = new Date()): Promise<boolean> {
    return (await this.db.run("UPDATE calls SET text_status = 'skipped', text_skip_reason = ?, text_updated_at = ? WHERE id = ? AND text_status = 'none'", [reason, at.toISOString(), callId])) > 0;
  }

  async releaseText(callId: string): Promise<void> {
    await this.db.run('DELETE FROM text_claims WHERE call_id = ?', [callId]);
  }

  async refundCap(callId: string): Promise<boolean> {
    return this.db.tx(async (db) => {
      const [row] = await db.all<{ text_counted_day: string | null }>('SELECT text_counted_day FROM calls WHERE id = ?', [callId]);
      if (!row?.text_counted_day) return false;
      const cleared = await db.run('UPDATE calls SET text_counted_day = NULL WHERE id = ? AND text_counted_day IS NOT NULL', [callId]);
      if (cleared === 0) return false;
      await db.run('UPDATE daily_counts SET count = count - 1 WHERE day = ? AND count > 0', [row.text_counted_day]);
      return true;
    });
  }

  async startSending(callId: string, staleBefore: string, at: Date = new Date()): Promise<boolean> {
    return (
      (await this.db.run(
        "UPDATE calls SET text_status = 'sending', text_attempts = text_attempts + 1, text_updated_at = ? WHERE id = ? AND (text_status = 'pending' OR (text_status = 'sending' AND text_updated_at < ?))",
        [at.toISOString(), callId, staleBefore],
      )) > 0
    );
  }

  async retryText(callId: string, reason: string, at: Date = new Date()): Promise<void> {
    await this.db.run("UPDATE calls SET text_status = 'pending', text_reason = ?, text_updated_at = ? WHERE id = ? AND text_status = 'sending'", [reason, at.toISOString(), callId]);
  }

  async setSendAt(messageId: string, sendAt: string): Promise<void> {
    await this.db.run('UPDATE calls SET text_send_at = ? WHERE text_message_id = ?', [sendAt, messageId]);
  }

  async recordSent(callId: string, messageId: string, status: TextStatus, sendAt: string | null, at: Date = new Date()): Promise<void> {
    await this.db.run(
      `UPDATE calls SET text_message_id = ?, text_send_at = ?, text_updated_at = ?,
       text_status = CASE WHEN text_status IN ('pending', 'sending') THEN ? ELSE text_status END WHERE id = ?`,
      [messageId, sendAt, at.toISOString(), status, callId],
    );
  }

  async failText(callId: string, reason: string, status: TextStatus = 'failed', at: Date = new Date()): Promise<boolean> {
    return (await this.db.run("UPDATE calls SET text_status = ?, text_reason = ?, text_updated_at = ? WHERE id = ? AND text_status IN ('pending', 'sending')", [status, reason, at.toISOString(), callId])) > 0;
  }

  async setMessageStatus(messageId: string, status: TextStatus, channel?: string, reason?: string, at: Date = new Date()): Promise<Call | undefined> {
    if (!(status in RANK) || status === 'none' || status === 'skipped') return undefined;
    const guard = FAILURES.has(status) ? " AND text_status NOT IN ('delivered', 'read')" : '';
    const changed = await this.db.run(
      `UPDATE calls SET text_status = ?, text_channel = COALESCE(?, text_channel), text_reason = COALESCE(?, text_reason), text_updated_at = ?
       WHERE text_message_id = ? AND ${rankCase('text_status')} <= ${RANK[status]}${guard}`,
      [status, channel ?? null, reason ?? null, at.toISOString(), messageId],
    );
    if (changed === 0) return undefined;
    const row = await this.one<CallRow>('SELECT * FROM calls WHERE text_message_id = ?', [messageId]);
    return row && toCall(row);
  }

  async hasTexted(caller: string): Promise<boolean> {
    return (await this.one('SELECT 1 AS found FROM calls WHERE caller = ? AND text_message_id IS NOT NULL LIMIT 1', [caller])) !== undefined;
  }

  async dailyCount(day: string): Promise<number> {
    const row = await this.one<{ count: number }>('SELECT count FROM daily_counts WHERE day = ?', [day]);
    return row ? Number(row.count) : 0;
  }

  async setOptOut(phone: string, source: string, at: Date): Promise<void> {
    await this.db.run('INSERT INTO opt_outs (phone, source, at) VALUES (?, ?, ?) ON CONFLICT (phone) DO NOTHING', [phone, source, at.toISOString()]);
  }

  async clearOptOut(phone: string): Promise<void> {
    await this.db.run('DELETE FROM opt_outs WHERE phone = ?', [phone]);
  }

  async isOptedOut(phone: string): Promise<boolean> {
    return (await this.one('SELECT 1 AS found FROM opt_outs WHERE phone = ?', [phone])) !== undefined;
  }

  async listOptOuts(): Promise<OptOut[]> {
    return this.db.all<OptOut>('SELECT phone, source, at FROM opt_outs ORDER BY at DESC');
  }

  async addReply(reply: Omit<Reply, 'handledAt'>): Promise<boolean> {
    return (
      (await this.db.run(
        `INSERT INTO replies (id, caller, call_id, text, channel, kind, keyword, status, message_id, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
        [reply.id, reply.caller, reply.callId, reply.text, reply.channel, reply.kind, reply.keyword, reply.status, reply.messageId, reply.receivedAt],
      )) > 0
    );
  }

  async getReply(id: string): Promise<Reply | undefined> {
    const row = await this.one<ReplyRow>('SELECT * FROM replies WHERE id = ?', [id]);
    return row && toReply(row);
  }

  async listReplies(limit: number, filter: { status?: ReplyStatus } = {}): Promise<Reply[]> {
    if (filter.status) {
      return (
        await this.db.all<ReplyRow>('SELECT * FROM replies WHERE status = ? ORDER BY received_at DESC, id DESC LIMIT ?', [filter.status, limit])
      ).map(toReply);
    }
    return (await this.db.all<ReplyRow>('SELECT * FROM replies ORDER BY received_at DESC, id DESC LIMIT ?', [limit])).map(toReply);
  }

  async repliesFromCaller(caller: string, limit: number): Promise<Reply[]> {
    return (await this.db.all<ReplyRow>('SELECT * FROM replies WHERE caller = ? ORDER BY received_at DESC, id DESC LIMIT ?', [caller, limit])).map(toReply);
  }

  async countOpenReplies(): Promise<number> {
    const row = await this.one<{ count: number | string }>("SELECT COUNT(*) AS count FROM replies WHERE status = 'open'");
    return Number(row?.count ?? 0);
  }

  async setReplyHandled(id: string, handled: boolean, at: Date): Promise<Reply | undefined> {
    const [from, to] = handled ? ['open', 'handled'] : ['handled', 'open'];
    await this.db.run("UPDATE replies SET status = ?, handled_at = ? WHERE id = ? AND status = ? AND kind = 'reply'", [to, handled ? at.toISOString() : null, id, from]);
    return this.getReply(id);
  }

  async enqueueAlert(id: string, text: string, now: Date): Promise<boolean> {
    const at = now.toISOString();
    return (await this.db.run("INSERT INTO alerts (id, text, attempts, state, created_at, next_at) VALUES (?, ?, 0, 'pending', ?, ?) ON CONFLICT (id) DO NOTHING", [id, text, at, at])) > 0;
  }

  async claimAlerts(now: Date, lockMs: number, limit: number): Promise<Alert[]> {
    const due = await this.db.all<AlertRow>("SELECT * FROM alerts WHERE state = 'pending' AND next_at <= ? ORDER BY created_at ASC LIMIT ?", [now.toISOString(), limit]);
    const claimed: Alert[] = [];
    for (const row of due) {
      const taken = await this.db.run("UPDATE alerts SET next_at = ? WHERE id = ? AND state = 'pending' AND next_at = ?", [new Date(now.getTime() + lockMs).toISOString(), row.id, row.next_at]);
      if (taken > 0) claimed.push(toAlert(row));
    }
    return claimed;
  }

  async finishAlert(id: string, result: { ok: true; at: Date } | { ok: false; error: string; retryAt: Date | null }): Promise<void> {
    if (result.ok) {
      await this.db.run("UPDATE alerts SET state = 'sent', sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?", [result.at.toISOString(), id]);
      return;
    }
    await this.db.run('UPDATE alerts SET state = ?, next_at = COALESCE(?, next_at), attempts = attempts + 1, last_error = ? WHERE id = ?', [
      result.retryAt ? 'pending' : 'failed',
      result.retryAt?.toISOString() ?? null,
      result.error.slice(0, 300),
      id,
    ]);
  }

  async listAlerts(limit: number): Promise<Alert[]> {
    return (await this.db.all<AlertRow>('SELECT * FROM alerts ORDER BY created_at DESC LIMIT ?', [limit])).map(toAlert);
  }

  async claimEvent(eventId: string): Promise<boolean> {
    return (await this.db.run('INSERT INTO seen_events (id, seen_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING', [eventId, new Date().toISOString()])) > 0;
  }

  async releaseEvent(eventId: string): Promise<void> {
    await this.db.run('DELETE FROM seen_events WHERE id = ?', [eventId]);
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}

class Rollback extends Error {
  constructor(readonly result: ClaimResult) {
    super(result);
  }
}

export const newId = () => randomUUID();
