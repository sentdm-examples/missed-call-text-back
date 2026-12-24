import type { Config } from './config';

export type CallState = 'ringing' | 'answered' | 'missed' | 'ended' | 'ignored';
export type Decision = 'ring' | 'after_hours' | 'no_phones' | 'passthrough' | 'unknown';
export type Direction = 'inbound' | 'outbound';
export type TextStatus =
  | 'none'
  | 'pending'
  | 'sending'
  | 'scheduled'
  | 'queued'
  | 'processed'
  | 'routed'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'blocked'
  | 'filtered'
  | 'cancelled'
  | 'skipped';

export interface Call {
  id: string;
  number: string;
  direction: Direction;
  caller: string | null;
  callerKind: string;
  decision: Decision;
  answer: string | null;
  state: CallState;
  missReason: string | null;
  failureReason: string | null;
  durationSeconds: number | null;
  answeredAt: string | null;
  endedAt: string | null;
  receivedAt: string;
  checkedAt: string | null;
  note: string | null;
  attempts: number;
  textStatus: TextStatus;
  textSkipReason: string | null;
  textMessageId: string | null;
  textChannel: string | null;
  textReason: string | null;
  textSendAt: string | null;
  textUpdatedAt: string | null;
  textAttempts: number;
}

export interface CallRow {
  id: string;
  number: string;
  direction: Direction;
  caller: string | null;
  caller_kind: string;
  decision: Decision;
  answer: string | null;
  state: CallState;
  miss_reason: string | null;
  failure_reason: string | null;
  duration_seconds: number | null;
  answered_at: string | null;
  ended_at: string | null;
  received_at: string;
  checked_at: string | null;
  note: string | null;
  attempts: number;
  text_status: TextStatus;
  text_skip_reason: string | null;
  text_message_id: string | null;
  text_channel: string | null;
  text_reason: string | null;
  text_send_at: string | null;
  text_updated_at: string | null;
  text_attempts: number;
}

export interface NewCall {
  id: string;
  number: string;
  direction: Direction;
  caller: string | null;
  callerKind: string;
  decision: Decision;
  answer: string | null;
  state: CallState;
  missReason?: string | null;
  receivedAt: string;
}

export interface CallPatch {
  state?: CallState;
  missReason?: string | null;
  failureReason?: string | null;
  durationSeconds?: number | null;
  answeredAt?: string | null;
  endedAt?: string | null;
  checkedAt?: string | null;
  note?: string | null;
  caller?: string | null;
  callerKind?: string;
  textSkipReason?: string | null;
  textStatus?: TextStatus;
}

export interface ClaimInput {
  callId: string;
  caller: string;
  now: Date;
  windowMs: number;
  day: string;
  dailyCap: number;
}

export type ClaimResult = 'claimed' | 'already' | 'window' | 'cap';

export type ReplyKind = 'reply' | 'keyword';
export type ReplyKeyword = 'opt_out' | 'opt_in' | 'help';
export const REPLY_STATUSES = ['open', 'handled', 'flagged'] as const;
export type ReplyStatus = (typeof REPLY_STATUSES)[number];

export interface Reply {
  id: string;
  caller: string;
  callId: string | null;
  text: string;
  channel: string | null;
  kind: ReplyKind;
  keyword: ReplyKeyword | null;
  status: ReplyStatus;
  messageId: string | null;
  receivedAt: string;
  handledAt: string | null;
}

export interface ReplyRow {
  id: string;
  caller: string;
  call_id: string | null;
  text: string;
  channel: string | null;
  kind: ReplyKind;
  keyword: ReplyKeyword | null;
  status: ReplyStatus;
  message_id: string | null;
  received_at: string;
  handled_at: string | null;
}

export interface OptOut {
  phone: string;
  source: string;
  at: string;
}

export interface Alert {
  id: string;
  text: string;
  attempts: number;
  state: 'pending' | 'sent' | 'failed';
  createdAt: string;
  nextAt: string;
  sentAt: string | null;
  lastError: string | null;
}

export interface AlertRow {
  id: string;
  text: string;
  attempts: number;
  state: 'pending' | 'sent' | 'failed';
  created_at: string;
  next_at: string;
  sent_at: string | null;
  last_error: string | null;
}

export interface CallCounts {
  today: { calls: number; missed: number; answered: number; texted: number; delivered: number; failed: number; skipped: number };
  failedAllTime: number;
}

export interface Store {
  saveDecision(input: NewCall): Promise<Call>;
  touchCall(input: { id: string; number: string; direction: Direction; caller: string | null; callerKind: string; state: CallState; receivedAt: string }): Promise<Call>;
  getCall(id: string): Promise<Call | undefined>;
  listCalls(limit: number): Promise<Call[]>;
  /** Counts inbound calls received in [dayStart, dayEnd), plus failed texts over all time. */
  callCounts(dayStart: string, dayEnd: string): Promise<CallCounts>;
  callsFromCaller(caller: string, limit: number): Promise<Call[]>;
  textsToRetract(caller: string): Promise<Call[]>;
  updateCall(id: string, patch: CallPatch): Promise<void>;
  settleCall(id: string, from: CallState[], patch: CallPatch): Promise<boolean>;
  staleCalls(receivedBefore: string, checkedBefore: string, limit: number): Promise<Call[]>;
  unfinishedTexts(updatedBefore: string, limit: number): Promise<Call[]>;
  openTexts(updatedBefore: string, dueBefore: string, limit: number): Promise<Call[]>;
  missedWithoutText(receivedAfter: string, receivedBefore: string, limit: number): Promise<Call[]>;
  claimText(input: ClaimInput): Promise<ClaimResult>;
  skipText(callId: string, reason: string, at?: Date): Promise<boolean>;
  releaseText(callId: string): Promise<void>;
  startSending(callId: string, staleBefore: string, at?: Date): Promise<boolean>;
  retryText(callId: string, reason: string, at?: Date): Promise<void>;
  setSendAt(messageId: string, sendAt: string): Promise<void>;
  recordSent(callId: string, messageId: string, status: TextStatus, sendAt: string | null, at?: Date): Promise<void>;
  failText(callId: string, reason: string, status?: TextStatus, at?: Date): Promise<boolean>;
  refundCap(callId: string): Promise<boolean>;
  setMessageStatus(messageId: string, status: TextStatus, channel?: string, reason?: string, at?: Date): Promise<Call | undefined>;
  hasTexted(caller: string): Promise<boolean>;
  dailyCount(day: string): Promise<number>;
  setOptOut(phone: string, source: string, at: Date): Promise<void>;
  clearOptOut(phone: string): Promise<void>;
  isOptedOut(phone: string): Promise<boolean>;
  listOptOuts(): Promise<OptOut[]>;
  addReply(reply: Omit<Reply, 'handledAt'>): Promise<boolean>;
  getReply(id: string): Promise<Reply | undefined>;
  listReplies(limit: number, filter?: { status?: ReplyStatus }): Promise<Reply[]>;
  repliesFromCaller(caller: string, limit: number): Promise<Reply[]>;
  countOpenReplies(): Promise<number>;
  setReplyHandled(id: string, handled: boolean, at: Date): Promise<Reply | undefined>;
  enqueueAlert(id: string, text: string, now: Date): Promise<boolean>;
  claimAlerts(now: Date, lockMs: number, limit: number): Promise<Alert[]>;
  finishAlert(id: string, result: { ok: true; at: Date } | { ok: false; error: string; retryAt: Date | null }): Promise<void>;
  listAlerts(limit: number): Promise<Alert[]>;
  claimEvent(eventId: string): Promise<boolean>;
  releaseEvent(eventId: string): Promise<void>;
  close(): Promise<void>;
}

export const EVENT_RETENTION_MS = 30 * 24 * 60 * 60_000;

export const isUniqueViolation = (err: unknown) => err instanceof Error && (err.message.includes('UNIQUE') || (err as { code?: string }).code === '23505');

export const toCall = (row: CallRow): Call => ({
  id: row.id,
  number: row.number,
  direction: row.direction,
  caller: row.caller,
  callerKind: row.caller_kind,
  decision: row.decision,
  answer: row.answer,
  state: row.state,
  missReason: row.miss_reason,
  failureReason: row.failure_reason,
  durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
  answeredAt: row.answered_at,
  endedAt: row.ended_at,
  receivedAt: row.received_at,
  checkedAt: row.checked_at,
  note: row.note,
  attempts: Number(row.attempts),
  textStatus: row.text_status,
  textSkipReason: row.text_skip_reason,
  textMessageId: row.text_message_id,
  textChannel: row.text_channel,
  textReason: row.text_reason,
  textSendAt: row.text_send_at,
  textUpdatedAt: row.text_updated_at,
  textAttempts: Number(row.text_attempts),
});

export const toReply = (row: ReplyRow): Reply => ({
  id: row.id,
  caller: row.caller,
  callId: row.call_id,
  text: row.text,
  channel: row.channel,
  kind: row.kind,
  keyword: row.keyword,
  status: row.status,
  messageId: row.message_id,
  receivedAt: row.received_at,
  handledAt: row.handled_at,
});

export const toAlert = (row: AlertRow): Alert => ({
  id: row.id,
  text: row.text,
  attempts: Number(row.attempts),
  state: row.state,
  createdAt: row.created_at,
  nextAt: row.next_at,
  sentAt: row.sent_at,
  lastError: row.last_error,
});

export async function openStore(config: Pick<Config, 'databaseUrl' | 'databasePath'> & { serverless?: boolean }): Promise<Store> {
  if (config.databaseUrl) {
    const { PostgresStore } = await import('./postgres-store');
    return PostgresStore.connect(config.databaseUrl, { serverless: config.serverless === true });
  }
  const { SqliteStore } = await import('./sqlite-store');
  return new SqliteStore(config.databasePath);
}
