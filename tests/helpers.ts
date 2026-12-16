import { createHmac, randomUUID } from 'node:crypto';
import { afterEach } from 'node:test';
import SentDm from '@sentdm/sentdm';
import { type App, createApp } from '../src/app';
import { type Config, loadConfig } from '../src/config';
import type { CallbackTest, ContactInfo, MessageStatus, RemoteCall, SendRequest, Sent, TemplateDefinition, TemplateReport, VoiceEnabled, VoiceNumberInfo, WebhookInfo } from '../src/messenger';
import { SqliteStore } from '../src/sqlite-store';
import { openStore, type Store } from '../src/store';

// biome-ignore lint/suspicious/noExplicitAny: test responses are untyped JSON
export type Body = any;

export const WEBHOOK_KEY = Buffer.from('test-webhook-key-0123456789');
export const WEBHOOK_SECRET = `whsec_${WEBHOOK_KEY.toString('base64')}`;
export const CALLBACK_KEY = Buffer.from('test-callback-key-9876543210');
export const CALLBACK_SECRET = `whsec_${CALLBACK_KEY.toString('base64')}`;

export const VOICE_NUMBER = '+14155550100';
export const FRONT_DESK = '+14155550111';
export const CALLER = '+14155550142';
export const OTHER_CALLER = '+14155550143';

export const baseEnv = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  NODE_ENV: 'test',
  SENT_DM_API_KEY: 'test-key',
  SENT_DM_WEBHOOK_SECRET: WEBHOOK_SECRET,
  SENT_VOICE_CALLBACK_SECRET: CALLBACK_SECRET,
  VOICE_NUMBER,
  FORWARD_TO: FRONT_DESK,
  BUSINESS_NAME: 'Maple Street Dental',
  BUSINESS_TIMEZONE: 'America/New_York',
  QUIET_HOURS: '',
  ...overrides,
});

export const POSTGRES_URL = process.env.TEST_DATABASE_URL ?? '';

const opened: Store[] = [];

afterEach(async () => {
  for (const store of opened.splice(0)) await store.close().catch(() => undefined);
});

export async function openTestStore(): Promise<Store> {
  let store: Store;
  if (POSTGRES_URL) {
    store = await openStore({ databaseUrl: POSTGRES_URL, databasePath: '' });
    const db = (store as unknown as { db: { run(sql: string): Promise<number> } }).db;
    await db.run('TRUNCATE calls, text_claims, daily_counts, opt_outs, replies, alerts, seen_events');
  } else {
    store = new SqliteStore(':memory:');
  }
  opened.push(store);
  return store;
}

export function sentError(status: number, message: string, code = 'ERR_TEST'): Error {
  return SentDm.APIError.generate(status, { error: { code, message }, meta: { request_id: 'req_test' } }, message, new Headers());
}

export class FakeSent implements Sent {
  sends: { id: string; request: SendRequest }[] = [];
  cancels: string[] = [];
  sendFailure: Error | undefined;
  failFor = new Set<string>();
  gate: Promise<void> | undefined;
  sendAttempts = 0;
  statuses = new Map<string, MessageStatus>();
  remoteCalls = new Map<string, RemoteCall>();
  callLookups: string[] = [];
  callLookupFailure: Error | undefined;
  contacts = new Map<string, ContactInfo>();
  contactFailure: Error | undefined;
  contactLookups: string[] = [];
  cancelFailure: Error | undefined;
  accountFailure: Error | undefined;
  voice: VoiceNumberInfo[] = [];
  hooks: WebhookInfo[] = [];
  templateStatus = new Map<string, string>();
  canReceiveReplies = true;
  created: { templates: string[]; webhooks: { name: string; url: string; eventTypes: string[] }[]; voice: { number: string; callbackUrl: string }[] } = { templates: [], webhooks: [], voice: [] };
  callbackTest: CallbackTest = { outcome: 'ok', reason: null, message: null, path: null, statusCode: 200 };
  private keys = new Map<string, string>();
  private counter = 0;

  constructor(private readonly config: Config) {
    this.templateStatus.set(config.templateName, 'APPROVED');
    this.templateStatus.set(config.templateNoLinkName, 'APPROVED');
  }

  async send(request: SendRequest): Promise<string> {
    this.sendAttempts++;
    if (this.gate) await this.gate;
    if (this.sendFailure) throw this.sendFailure;
    if (this.failFor.has(request.to)) throw sentError(400, 'The number cannot receive texts.', 'DELIVERY_003');
    if (request.idempotencyKey) {
      const known = this.keys.get(request.idempotencyKey);
      if (known) return known;
    }
    const id = `msg-${++this.counter}`;
    if (request.idempotencyKey) this.keys.set(request.idempotencyKey, id);
    this.sends.push({ id, request });
    return id;
  }

  async cancel(messageId: string): Promise<void> {
    if (this.cancelFailure) throw this.cancelFailure;
    this.cancels.push(messageId);
  }

  async status(messageId: string): Promise<MessageStatus> {
    return this.statuses.get(messageId) ?? {};
  }

  async getCall(callId: string): Promise<RemoteCall | undefined> {
    this.callLookups.push(callId);
    if (this.callLookupFailure) throw this.callLookupFailure;
    return this.remoteCalls.get(callId);
  }

  async contact(phone: string): Promise<ContactInfo | undefined> {
    this.contactLookups.push(phone);
    if (this.contactFailure) throw this.contactFailure;
    return this.contacts.get(phone);
  }

  async templateReport(): Promise<TemplateReport[]> {
    return [
      { purpose: 'Text with a booking link', preferred: this.config.templateName, preferredStatus: this.templateStatus.get(this.config.templateName) ?? 'MISSING', using: this.config.templateName },
      { purpose: 'Text without a booking link', preferred: this.config.templateNoLinkName, preferredStatus: this.templateStatus.get(this.config.templateNoLinkName) ?? 'MISSING', using: this.config.templateNoLinkName },
    ];
  }

  async verify(): Promise<string[]> {
    return [];
  }

  async twoWay(): Promise<boolean> {
    return this.canReceiveReplies;
  }

  async account() {
    if (this.accountFailure) throw this.accountFailure;
    return { id: 'acct-1', name: 'Maple Street Dental' };
  }

  async voiceNumbers(): Promise<VoiceNumberInfo[]> {
    return this.voice;
  }

  async webhooks(): Promise<WebhookInfo[]> {
    return this.hooks;
  }

  async templateNames(): Promise<Map<string, string>> {
    return new Map(this.templateStatus);
  }

  async createTemplate(definition: TemplateDefinition): Promise<string> {
    this.created.templates.push(definition.name);
    this.templateStatus.set(definition.name, 'PENDING');
    return 'PENDING';
  }

  async createWebhook(input: { name: string; url: string; eventTypes: string[] }) {
    this.created.webhooks.push(input);
    return { url: input.url, secret: WEBHOOK_SECRET };
  }

  async enableVoice(input: { number: string; callbackUrl: string }): Promise<VoiceEnabled> {
    this.created.voice.push(input);
    return { number: input.number, status: 'ACTIVE', callbackUrl: input.callbackUrl, secret: CALLBACK_SECRET };
  }

  async rotateVoiceSecret(): Promise<string> {
    return CALLBACK_SECRET;
  }

  async testVoiceCallback(): Promise<CallbackTest> {
    return this.callbackTest;
  }

  holdSends(): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.gate = promise;
    return () => {
      this.gate = undefined;
      resolve();
    };
  }
}

export function sign(key: Buffer, id: string, timestamp: number, raw: string): string {
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.`).update(Buffer.from(raw, 'utf8')).digest('base64')}`;
}

export interface Reply {
  status: number;
  body: Body;
  headers: Headers;
}

export interface SignOptions {
  id?: string;
  timestamp?: number;
  signature?: string;
  raw?: string;
  key?: Buffer;
  omit?: string[];
  retry?: boolean;
  prefix?: 'webhook' | 'x-webhook';
  /** v1 only: the unique `x-webhook-event-id` of a webhook. Defaults to a fresh id for every request. */
  eventId?: string;
  /** Extra headers, added after the signed ones. */
  headers?: Record<string, string>;
}

export interface Harness {
  config: Config;
  store: Store;
  sent: FakeSent;
  app: App;
  api: App['api'];
  alertRequests: { url: string; body: Body }[];
  alertStatus: { value: number };
  clock: { frozen: Date | undefined };
  at(date: Date | string): void;
  settle(): Promise<void>;
  call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Reply>;
  question(overrides?: Record<string, unknown>, options?: SignOptions): Promise<Reply>;
  webhook(event: unknown, options?: SignOptions): Promise<Reply>;
  callEvent(name: string, callId: string, payload?: Record<string, unknown>, options?: SignOptions): Promise<Reply>;
  messageEvent(name: string, messageId: string, payload?: Record<string, unknown>, options?: SignOptions): Promise<Reply>;
  inbound(text: string, phone?: string, extra?: Record<string, unknown>, options?: SignOptions): Promise<Reply>;
  login(password?: string): Promise<string>;
  admin(path: string, cookie: string, init?: { method?: string; body?: unknown }): Promise<Reply>;
  newCallId(): string;
}

export async function createHarness(env: Record<string, string> = {}, options: { store?: Store; saveDeadlineMs?: number } = {}): Promise<Harness> {
  const config = loadConfig(baseEnv(env));
  const store = options.store ?? (await openTestStore());
  const sent = new FakeSent(config);
  const clock: Harness['clock'] = { frozen: undefined };
  const alertRequests: Harness['alertRequests'] = [];
  const alertStatus = { value: 200 };
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    alertRequests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response('ok', { status: alertStatus.value });
  }) as typeof fetch;
  const app = createApp({ config, store, sent, fetcher, now: () => clock.frozen ?? new Date(), ...(options.saveDeadlineMs !== undefined && { saveDeadlineMs: options.saveDeadlineMs }) });
  let eventCounter = 0;
  let callCounter = 0;

  const call: Harness['call'] = async (method, path, body, headers = {}) => {
    const init: RequestInit = { method, headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers } };
    if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    const res = await app.api(new Request(`http://localhost${path}`, init));
    const text = await res.text();
    let parsed: Body = text;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { status: res.status, body: parsed, headers: res.headers };
  };

  const signed = async (path: string, key: Buffer, raw: string, options: SignOptions): Promise<Reply> => {
    const id = options.id ?? `evt-${++eventCounter}`;
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const prefix = options.prefix ?? 'webhook';
    const headers: Record<string, string> = {
      [`${prefix}-id`]: id,
      [`${prefix}-timestamp`]: String(timestamp),
      [`${prefix}-signature`]: options.signature ?? sign(options.key ?? key, id, timestamp, raw),
      ...(prefix === 'x-webhook' && path === '/webhooks/sent' && { 'x-webhook-event-id': options.eventId ?? `ev-${++eventCounter}` }),
      ...(options.retry && { 'x-sent-retry': '1' }),
    };
    for (const name of options.omit ?? []) delete headers[`${prefix}-${name}`];
    return call('POST', path, raw, { ...headers, ...options.headers });
  };

  const newCallId = () => `call_9f2ab000-0000-4000-8000-${String(++callCounter).padStart(12, '0')}`;

  const harness: Harness = {
    config,
    store,
    sent,
    app,
    api: app.api,
    alertRequests,
    alertStatus,
    clock,
    at(date) {
      clock.frozen = new Date(date);
    },
    settle: () => app.background.idle(),
    call,
    newCallId,
    question(overrides = {}, signOptions = {}) {
      const body = {
        type: 'call.request',
        version: '1',
        callId: newCallId(),
        number: VOICE_NUMBER,
        timestamp: new Date().toISOString(),
        direction: 'inbound',
        from: { kind: 'number', number: CALLER },
        to: { kind: 'number', number: VOICE_NUMBER },
        ...overrides,
      };
      return signed('/voice/callback', CALLBACK_KEY, signOptions.raw ?? JSON.stringify(body), signOptions);
    },
    webhook(event, signOptions = {}) {
      return signed('/webhooks/sent', WEBHOOK_KEY, signOptions.raw ?? JSON.stringify(event), signOptions);
    },
    callEvent(name, callId, payload = {}, signOptions = {}) {
      return harness.webhook(
        { field: 'call', event: name, timestamp: new Date().toISOString(), payload: { call_id: callId, channel: 'voice', number: VOICE_NUMBER, mode: 'inapp', updated_at: new Date().toISOString(), ...payload } },
        signOptions,
      );
    },
    messageEvent(name, messageId, payload = {}, signOptions = {}) {
      return harness.webhook({ field: 'message', event: name, timestamp: new Date().toISOString(), payload: { message_id: messageId, channel: 'sms', updated_at: new Date().toISOString(), ...payload } }, signOptions);
    },
    inbound(text, phone = CALLER, extra = {}, signOptions = {}) {
      return harness.webhook(
        { field: 'message', event: 'message.received', timestamp: new Date().toISOString(), payload: { message_id: randomUUID(), inbound_number: phone, outbound_number: VOICE_NUMBER, channel: 'sms', text, ...extra } },
        signOptions,
      );
    },
    async login(password = config.adminPassword) {
      const res = await call('POST', '/api/admin/login', { password });
      return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    },
    admin(path, cookie, init = {}) {
      return call(init.method ?? 'GET', path, init.body, { cookie });
    },
  };
  return harness;
}

export const remoteCall = (overrides: Partial<RemoteCall> & { id: string }): RemoteCall => ({
  direction: 'inbound',
  status: 'COMPLETED',
  failureReason: null,
  fromKind: 'number',
  fromValue: CALLER,
  toKind: 'number',
  toValue: VOICE_NUMBER,
  number: VOICE_NUMBER,
  durationSeconds: 0,
  connectedNumber: null,
  answeredAt: null,
  endedAt: new Date().toISOString(),
  startedAt: new Date().toISOString(),
  ...overrides,
});

export const quietConsole = () => {
  const original = { error: console.error, warn: console.warn };
  console.error = () => undefined;
  console.warn = () => undefined;
  return () => {
    console.error = original.error;
    console.warn = original.warn;
  };
};

export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
