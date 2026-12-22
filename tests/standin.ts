import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fakeWhsec } from './fake-secret';

// biome-ignore lint/suspicious/noExplicitAny: canned JSON is untyped on purpose
type Json = any;

export interface Recorded {
  method: string;
  /** The path with percent escapes decoded, for example /v3/channels/voice/+14155550100/test. */
  path: string;
  rawPath: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: Json;
  params: Record<string, string>;
}

export interface StandInReply {
  status: number;
  body: unknown;
}

type Handler = (request: Recorded) => unknown;

interface Override {
  pattern: string;
  handler: Handler;
  raw: boolean;
  remaining: number;
}

export interface StandInState {
  me: { id: string; name: string };
  templates: { id: string; name: string; status: string }[];
  /** Page size that the list routes use, so tests can force several pages. */
  pageSize: number;
  channels: Json;
  voiceNumbers: Json[];
  webhooks: Json[];
  calls: Record<string, Json>;
  contacts: Record<string, Json>;
  messageStatus: Record<string, Json>;
  /** The secret that `POST /v3/channels/voice` returns, or null when Sent does not show one. */
  voiceSecret: string | null;
  rotatedSecret: string | null;
  callbackTest: Json;
  createdWebhookSecret: string | null;
}

const SUCCESS = (data: unknown, extra: Record<string, unknown> = {}) => ({ success: true, data, error: null, meta: { request_id: 'req_standin', version: 'v3', ...extra } });

export const failureBody = (code: string, message: string, details?: Record<string, string[]>) => ({
  success: false,
  data: null,
  error: { code, message, ...(details && { details }) },
  meta: { request_id: 'req_standin', version: 'v3' },
});

const segments = (path: string) => path.split('/').filter(Boolean);

function match(pattern: string, path: string): Record<string, string> | undefined {
  const want = segments(pattern);
  const have = segments(path);
  if (want.length !== have.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const part = want[i] as string;
    if (part.startsWith(':')) params[part.slice(1)] = have[i] as string;
    else if (part !== have[i]) return undefined;
  }
  return params;
}

function pageOf(items: Json[], request: Recorded, size: number, key: string) {
  const page = Math.max(1, Number(request.query.page ?? 1));
  const pageSize = Math.min(size, Number(request.query.page_size ?? size));
  const slice = items.slice((page - 1) * pageSize, page * pageSize);
  return { [key]: slice, pagination: { page, page_size: pageSize, total_count: items.length, total_pages: Math.max(1, Math.ceil(items.length / pageSize)), has_more: page * pageSize < items.length } };
}

export function defaultState(): StandInState {
  return {
    me: { id: 'acct-1', name: 'Maple Street Dental' },
    templates: [
      { id: 'tpl-1', name: 'missed_call_text_back', status: 'APPROVED' },
      { id: 'tpl-2', name: 'missed_call_text_back_no_link', status: 'APPROVED' },
    ],
    pageSize: 100,
    channels: {
      sms: [{ country: 'us', number_type: '10DLC', numbers: [{ status: 'ACTIVE', sender_value: '+14155550100' }] }],
      whatsapp: null,
      rcs: null,
    },
    voiceNumbers: [{ number: '+14155550100', status: 'ACTIVE', callback_url: 'http://127.0.0.1:3000/voice/callback', routes_to: 'callback', default_for_app_calls: false }],
    webhooks: [{ id: 'hook-1', display_name: 'Missed call text-back', endpoint_url: 'http://127.0.0.1:3000/webhooks/sent', event_types: ['call', 'message', 'contact'], is_active: true }],
    calls: {},
    contacts: {},
    messageStatus: {},
    voiceSecret: fakeWhsec('stand-in-voice-secret'),
    rotatedSecret: fakeWhsec('stand-in-rotated-secret'),
    callbackTest: { outcome: 'ok', response: { status_code: 200 } },
    createdWebhookSecret: fakeWhsec('stand-in-webhook-secret'),
  };
}

/**
 * A small HTTP server that plays the Sent API. It records every request and answers canned
 * JSON in the `{ success, data, error, meta }` shape. Change `state` for different data, `on`
 * for a custom answer to one route, and `fail` to make a route answer with an error status.
 */
export class StandIn {
  readonly requests: Recorded[] = [];
  state: StandInState = defaultState();
  url = '';
  private overrides: Override[] = [];
  private server: Server | undefined;

  static async start(): Promise<StandIn> {
    const standIn = new StandIn();
    standIn.server = createServer((req, res) => {
      standIn
        .handle(req)
        .then((reply) => {
          res.writeHead(reply.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(reply.body));
        })
        .catch((err: unknown) => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify(failureBody('STANDIN_BUG', err instanceof Error ? err.message : String(err))));
        });
    });
    standIn.server.listen(0, '127.0.0.1');
    await once(standIn.server, 'listening');
    standIn.url = `http://127.0.0.1:${(standIn.server.address() as AddressInfo).port}`;
    return standIn;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    this.server?.close();
    if (this.server) await once(this.server, 'close');
    this.server = undefined;
  }

  /** Forgets recorded requests and custom answers and restores the canned data. */
  reset(): void {
    this.requests.length = 0;
    this.overrides = [];
    this.state = defaultState();
  }

  /** Answers a route such as `POST /v3/messages/:id/cancel` with the returned data in a success envelope. */
  on(route: string, handler: Handler | unknown, times = Number.POSITIVE_INFINITY): this {
    this.overrides.push({ pattern: route, handler: typeof handler === 'function' ? (handler as Handler) : () => handler, raw: false, remaining: times });
    return this;
  }

  /** Answers a route with the exact status and body that the handler returns. */
  onRaw(route: string, handler: (request: Recorded) => StandInReply, times = Number.POSITIVE_INFINITY): this {
    this.overrides.push({ pattern: route, handler, raw: true, remaining: times });
    return this;
  }

  /** Makes a route answer with an error status in Sent's error shape. */
  fail(route: string, status: number, error: { code?: string; message?: string; details?: Record<string, string[]> } = {}, times = Number.POSITIVE_INFINITY): this {
    return this.onRaw(route, () => ({ status, body: failureBody(error.code ?? `ERR_${status}`, error.message ?? `Stand-in failure ${status}`, error.details) }), times);
  }

  requestsTo(route: string): Recorded[] {
    const [method, pattern] = route.split(' ') as [string, string];
    return this.requests.filter((r) => r.method === method && match(pattern, r.path));
  }

  last(route: string): Recorded {
    const found = this.requestsTo(route).at(-1);
    if (!found) throw new Error(`The stand-in saw no request for ${route}. It saw: ${this.requests.map((r) => `${r.method} ${r.path}`).join(', ') || 'nothing'}`);
    return found;
  }

  private async handle(req: IncomingMessage): Promise<StandInReply> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://stand-in');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value.join(', ') : (value ?? '');
    let body: Json = text;
    try {
      body = text === '' ? undefined : JSON.parse(text);
    } catch {}
    const path = decodeURIComponent(url.pathname);
    const method = req.method ?? 'GET';
    const recorded: Recorded = { method, path, rawPath: url.pathname, query: Object.fromEntries(url.searchParams), headers, body, params: {} };
    this.requests.push(recorded);

    for (const override of this.overrides) {
      const [overrideMethod, pattern] = override.pattern.split(' ') as [string, string];
      const params = match(pattern, path);
      if (overrideMethod !== method || !params || override.remaining <= 0) continue;
      override.remaining--;
      recorded.params = params;
      const result = override.handler(recorded);
      return override.raw ? (result as StandInReply) : { status: 200, body: SUCCESS(result) };
    }
    return this.canned(recorded);
  }

  private canned(request: Recorded): StandInReply {
    const { method, path } = request;
    const { state } = this;
    const ok = (data: unknown, status = 200): StandInReply => ({ status, body: SUCCESS(data) });
    const missing = (what: string): StandInReply => ({ status: 404, body: failureBody('RESOURCE_001', `${what} was not found.`) });
    const found = (item: unknown, what: string) => (item ? ok(item) : missing(what));
    const body = request.body ?? {};

    const routes: [string, string, (params: Record<string, string>) => StandInReply][] = [
      ['GET', '/v3/me', () => ok(state.me)],
      ['GET', '/v3/templates', () => ok(pageOf(state.templates, request, state.pageSize, 'templates'))],
      ['POST', '/v3/templates', () => ok({ id: 'tpl-new', name: body.name, status: 'PENDING' }, 201)],
      ['GET', '/v3/channels', () => ok(state.channels)],
      ['GET', '/v3/channels/voice', () => ok(state.voiceNumbers)],
      ['POST', '/v3/channels/voice', () => ok({ number: body.number, status: 'ACTIVE', callback_url: body.callback_url, ...(state.voiceSecret && { callback_secret: state.voiceSecret }) }, 201)],
      ['POST', '/v3/channels/voice/:number/rotate-secret', (params) => ok({ number: params.number, callback_secret: state.rotatedSecret })],
      ['POST', '/v3/channels/voice/:number/test', () => ok(state.callbackTest)],
      ['GET', '/v3/webhooks', () => ok(pageOf(state.webhooks, request, state.pageSize, 'webhooks'))],
      [
        'POST',
        '/v3/webhooks',
        () => ok({ id: 'hook-new', endpoint_url: body.endpoint_url, display_name: body.display_name, event_types: body.event_types, ...(state.createdWebhookSecret && { signing_secret: state.createdWebhookSecret }) }, 201),
      ],
      ['POST', '/v3/messages', () => ok({ recipients: [{ message_id: 'msg-standin-1', to: body.to?.[0] }] }, 202)],
      ['POST', '/v3/messages/:id/cancel', (params) => ok({ id: params.id, status: 'CANCELLED' })],
      ['GET', '/v3/messages/:id', (params) => found(state.messageStatus[params.id as string], 'The message')],
      ['GET', '/v3/voice/calls/:id', (params) => found(state.calls[params.id as string], 'The call')],
      [
        'GET',
        '/v3/contacts',
        () => {
          const contact = state.contacts[request.query.phone ?? ''];
          return ok({ contacts: contact ? [contact] : [], pagination: { page: 1, page_size: 100, total_count: contact ? 1 : 0, total_pages: 1, has_more: false } });
        },
      ],
    ];
    for (const [routeMethod, pattern, answer] of routes) {
      const params = match(pattern, path);
      if (routeMethod === method && params) return answer(params);
    }
    return { status: 404, body: failureBody('ROUTE_001', `The stand-in has no route for ${method} ${path}.`) };
  }
}
