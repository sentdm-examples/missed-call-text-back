import type { Calls } from './calls';
import { createAdminAuth, matchesBearer } from './auth';
import type { Config } from './config';
import { type CsvColumn, csvResponse, toCsv } from './csv';
import { localDate } from './hours';
import { HttpError, json, readBytes, readJson } from './http';
import { explainSentError, type Sent } from './messenger';
import { maskPhone } from './phone';
import { type Check, checkReadiness } from './readiness';
import type { Replies } from './replies';
import { verifyWebhook } from './signature';
import type { Call, Reply, Store } from './store';
import type { Texts } from './texts';
import { parseQuestion } from './voice';

const MAX_QUESTION_BYTES = 32_000;
const READINESS_TTL_MS = 30_000;
const LIST_LIMIT = 500;

// Sent signs with the v2 `webhook-*` headers or the v1 `x-webhook-*` headers, and the two sets are never mixed.
// v2: `webhook-id` is the signed id and the unique event id. v1: `x-webhook-id` is the constant subscription id
// that is signed, and `x-webhook-event-id` is the unique event id used to deduplicate.
function webhookHeaders(req: Request) {
  const get = (name: string) => req.headers.get(name) ?? '';
  if (req.headers.has('webhook-id')) {
    const id = get('webhook-id');
    return { signedId: id, eventId: id, timestamp: get('webhook-timestamp'), signature: get('webhook-signature') };
  }
  return { signedId: get('x-webhook-id'), eventId: get('x-webhook-event-id'), timestamp: get('x-webhook-timestamp'), signature: get('x-webhook-signature') };
}

const decodeId = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const outcome = (call: Call) => (call.state === 'ringing' || call.state === 'answered' ? 'live' : call.state === 'ended' ? 'answered' : call.state);

const textView = (call: Call) => ({
  status: call.textStatus,
  skipReason: call.textSkipReason,
  channel: call.textChannel,
  reason: call.textReason,
  sendAt: call.textSendAt,
  updatedAt: call.textUpdatedAt,
});

export const callView = (call: Call) => ({
  id: call.id,
  phone: maskPhone(call.caller),
  hidden: call.caller === null,
  direction: call.direction,
  decision: call.decision,
  state: call.state,
  outcome: outcome(call),
  missReason: call.missReason,
  failureReason: call.failureReason,
  durationSeconds: call.durationSeconds,
  receivedAt: call.receivedAt,
  endedAt: call.endedAt,
  note: call.note,
  text: textView(call),
});

export const replyView = (reply: Reply) => ({
  id: reply.id,
  phone: maskPhone(reply.caller),
  callId: reply.callId,
  text: reply.text,
  channel: reply.channel,
  kind: reply.kind,
  keyword: reply.keyword,
  status: reply.status,
  receivedAt: reply.receivedAt,
  handledAt: reply.handledAt,
});

type CallRow = ReturnType<typeof callView>;
type ReplyRow = ReturnType<typeof replyView>;

/** The columns of GET /api/admin/calls.csv, in order. Documented in the README API table. */
export const CALL_CSV_COLUMNS: readonly CsvColumn<CallRow>[] = [
  { header: 'id', value: (r) => r.id },
  { header: 'phone', value: (r) => r.phone },
  { header: 'direction', value: (r) => r.direction },
  { header: 'decision', value: (r) => r.decision },
  { header: 'outcome', value: (r) => r.outcome },
  { header: 'miss_reason', value: (r) => r.missReason },
  { header: 'failure_reason', value: (r) => r.failureReason },
  { header: 'duration_seconds', value: (r) => r.durationSeconds },
  { header: 'received_at', value: (r) => r.receivedAt },
  { header: 'ended_at', value: (r) => r.endedAt },
  { header: 'text_status', value: (r) => r.text.status },
  { header: 'text_skip_reason', value: (r) => r.text.skipReason },
  { header: 'text_channel', value: (r) => r.text.channel },
  { header: 'text_send_at', value: (r) => r.text.sendAt },
  { header: 'note', value: (r) => r.note },
];

/** The columns of GET /api/admin/replies.csv, in order. Documented in the README API table. */
export const REPLY_CSV_COLUMNS: readonly CsvColumn<ReplyRow>[] = [
  { header: 'id', value: (r) => r.id },
  { header: 'phone', value: (r) => r.phone },
  { header: 'call_id', value: (r) => r.callId },
  { header: 'received_at', value: (r) => r.receivedAt },
  { header: 'kind', value: (r) => r.kind },
  { header: 'keyword', value: (r) => r.keyword },
  { header: 'status', value: (r) => r.status },
  { header: 'handled_at', value: (r) => r.handledAt },
  { header: 'channel', value: (r) => r.channel },
  { header: 'text', value: (r) => r.text },
];

export interface ApiDeps {
  config: Config;
  store: Store;
  sent: Sent;
  calls: Calls;
  texts: Texts;
  replies: Replies;
  /** Runs the periodic checks once. The cron route calls it. */
  tick?: () => Promise<void>;
  now?: () => Date;
}

export type Api = (req: Request) => Promise<Response>;

export function createApi(deps: ApiDeps): Api {
  const { config, store, sent, calls, replies } = deps;
  const now = deps.now ?? (() => new Date());
  const auth = createAdminAuth(config.adminPassword, config.trustProxy);
  let readiness: { at: number; origin: string; checks: Check[] } | undefined;

  async function voiceCallback(req: Request): Promise<Response> {
    if (!config.callbackSecret) return json({ error: 'SENT_VOICE_CALLBACK_SECRET is not configured, so questions cannot be verified.' }, 503);
    const raw = await readBytes(req, MAX_QUESTION_BYTES);
    const { signedId, timestamp, signature } = webhookHeaders(req);
    if (!verifyWebhook(raw, { id: signedId, timestamp, signature }, config.callbackSecret)) {
      return json({ error: 'Invalid signature' }, 401);
    }
    const parsed = parseQuestion(raw.toString('utf8'), config.defaultCountryCode);
    if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
    if (parsed.question.number !== config.voiceNumber) return json({ error: 'This app does not answer calls for that number.' }, 404);
    return json(await calls.answer(parsed.question));
  }

  async function webhook(req: Request): Promise<Response> {
    if (!config.webhookSecret) return json({ error: 'SENT_DM_WEBHOOK_SECRET is not configured, so webhooks cannot be verified.' }, 503);
    const raw = await readBytes(req);
    const { signedId, eventId, timestamp, signature } = webhookHeaders(req);
    if (!verifyWebhook(raw, { id: signedId, timestamp, signature }, config.webhookSecret) || !eventId) {
      return json({ error: 'Invalid webhook signature' }, 401);
    }

    let event: { field?: unknown; event?: unknown; payload?: Record<string, unknown> | null };
    try {
      event = JSON.parse(raw.toString('utf8'));
    } catch {
      return json({ error: 'The webhook body is not valid JSON.' }, 400);
    }
    if (!(await store.claimEvent(eventId))) return json({ received: true, duplicate: true });

    try {
      const name = typeof event?.event === 'string' ? event.event : '';
      const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {};
      if (event?.field === 'call') await calls.handleEvent(name, payload);
      else if (event?.field === 'message' && name === 'message.received') await replies.handleInbound(payload);
      else if (event?.field === 'message') await deps.texts.handleStatus(name, payload);
      else if (event?.field === 'contact') await replies.handleContact(name, payload);
      return json({ received: true });
    } catch (err) {
      await store.releaseEvent(eventId);
      console.error(`Webhook ${eventId} failed: ${explainSentError(err)?.message ?? (err instanceof Error ? err.message : err)}`);
      return json({ error: 'The event could not be processed. It can be delivered again.' }, 500);
    }
  }

  async function cronTick(req: Request): Promise<Response> {
    if (!config.cronSecret) {
      console.warn('A request to /api/cron/tick was refused because CRON_SECRET is not set.');
      return json({ error: 'Unauthorized.' }, 401);
    }
    if (!matchesBearer(req.headers.get('authorization'), config.cronSecret)) return json({ error: 'Unauthorized.' }, 401);
    const started = Date.now();
    await deps.tick?.();
    return json({ ok: true, tickedAt: now().toISOString(), durationMs: Date.now() - started });
  }

  async function summary(): Promise<Response> {
    const at = now();
    const today = localDate(at, config.timezone);
    const all = await store.listCalls(LIST_LIMIT);
    const todays = all.filter((c) => c.direction === 'inbound' && localDate(new Date(c.receivedAt), config.timezone) === today);
    const count = (test: (c: Call) => boolean) => todays.filter(test).length;
    const textFailed = (c: Call) => ['failed', 'blocked', 'filtered'].includes(c.textStatus);
    const alerts = await store.listAlerts(50);
    return json({
      today: {
        calls: todays.length,
        missed: count((c) => c.state === 'missed'),
        answered: count((c) => c.state === 'ended'),
        texted: count((c) => c.textMessageId !== null),
        delivered: count((c) => c.textStatus === 'delivered' || c.textStatus === 'read'),
        failed: count(textFailed),
        skipped: count((c) => c.textStatus === 'skipped'),
      },
      allTime: { failed: all.filter((c) => c.direction === 'inbound' && textFailed(c)).length },
      repliesOpen: (await store.listReplies(LIST_LIMIT)).filter((r) => r.status === 'open').length,
      optOuts: (await store.listOptOuts()).length,
      dailyTexts: { used: await store.dailyCount(today), cap: config.dailyTextCap },
      alerts: { configured: Boolean(config.alertWebhookUrl), pending: alerts.filter((a) => a.state === 'pending').length, failed: alerts.filter((a) => a.state === 'failed').length },
    });
  }

  function settings(): Response {
    return json({
      businessName: config.businessName,
      voiceNumber: maskPhone(config.voiceNumber),
      forwardTo: config.forwardTo ? maskPhone(config.forwardTo) : null,
      ringSeconds: config.ringSeconds,
      timezone: config.timezone,
      businessHours: config.businessHoursText || 'Always open',
      closedDates: config.schedule.closedDates,
      quietHours: config.quietHoursText || 'Off',
      textWindowHours: config.textWindowHours,
      dailyTextCap: config.dailyTextCap,
      answeredMinSeconds: config.answeredMinSeconds,
      bookingLink: config.bookingLink || null,
      template: config.bookingLink ? config.templateName : config.templateNoLinkName,
      alertsConfigured: Boolean(config.alertWebhookUrl),
      sandbox: config.sandbox,
      publicUrl: config.publicUrl || null,
    });
  }

  async function readinessChecks(req: Request, refresh: boolean): Promise<Check[]> {
    const forwarded = req.headers.get('x-forwarded-host');
    const origin = config.publicUrl || (forwarded ? `${req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || 'https'}://${forwarded.split(',')[0]?.trim()}` : new URL(req.url).origin);
    if (!refresh && readiness && readiness.origin === origin && Date.now() - readiness.at < READINESS_TTL_MS) return readiness.checks;
    const checks = await checkReadiness({ config, sent, origin });
    readiness = { at: Date.now(), origin, checks };
    return checks;
  }

  async function callDetail(id: string): Promise<Response> {
    const call = await store.getCall(id);
    if (!call) return json({ error: 'Call not found.' }, 404);
    const caller = call.caller;
    const history = caller ? await store.callsFromCaller(caller, 20) : [call];
    const replyList = caller ? (await store.listReplies(LIST_LIMIT)).filter((r) => r.caller === caller) : [];
    return json({
      ...callView(call),
      phoneFull: caller,
      optedOut: caller ? await store.isOptedOut(caller) : false,
      history: history.map(callView),
      replies: replyList.map(replyView),
    });
  }

  async function admin(req: Request, path: string, url: URL): Promise<Response> {
    const method = req.method;
    if (method === 'GET' && path === '/api/admin/summary') return summary();
    if (method === 'GET' && path === '/api/admin/settings') return settings();
    if (method === 'GET' && path === '/api/admin/readiness') return json(await readinessChecks(req, url.searchParams.get('refresh') === '1'));
    if (method === 'GET' && path === '/api/admin/calls') return json((await store.listCalls(LIST_LIMIT)).map(callView));
    if (method === 'GET' && path === '/api/admin/replies') return json((await store.listReplies(LIST_LIMIT)).map(replyView));
    if (method === 'GET' && path === '/api/admin/calls.csv') {
      return csvResponse(toCsv(CALL_CSV_COLUMNS, (await store.listCalls(LIST_LIMIT)).map(callView)), 'calls.csv');
    }
    if (method === 'GET' && path === '/api/admin/replies.csv') {
      return csvResponse(toCsv(REPLY_CSV_COLUMNS, (await store.listReplies(LIST_LIMIT)).map(replyView)), 'replies.csv');
    }

    const call = /^\/api\/admin\/calls\/([^/]+)$/.exec(path);
    if (method === 'GET' && call) return callDetail(decodeId(call[1] as string));

    const reply = /^\/api\/admin\/replies\/([^/]+)$/.exec(path);
    if (method === 'GET' && reply) {
      const found = await store.getReply(decodeId(reply[1] as string));
      return found ? json({ ...replyView(found), phoneFull: found.caller }) : json({ error: 'Reply not found.' }, 404);
    }

    const handled = /^\/api\/admin\/replies\/([^/]+)\/(handled|reopen)$/.exec(path);
    if (method === 'POST' && handled) {
      const id = decodeId(handled[1] as string);
      const existing = await store.getReply(id);
      if (!existing) return json({ error: 'Reply not found.' }, 404);
      if (existing.kind !== 'reply') return json({ error: 'Keyword messages such as STOP and HELP are handled by Sent and cannot be marked handled.' }, 400);
      return json(replyView((await store.setReplyHandled(id, handled[2] === 'handled', now())) as Reply));
    }
    return json({ error: 'Not found.' }, 404);
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method;

    if (path === '/healthz' && method === 'GET') return json({ ok: true });
    if (path === '/voice/callback' && method === 'POST') return voiceCallback(req);
    if (path === '/webhooks/sent' && method === 'POST') return webhook(req);
    if (path === '/api/cron/tick' && method === 'GET') return cronTick(req);
    if (path === '/api/config' && method === 'GET') return json({ businessName: config.businessName, timezone: config.timezone, sandbox: config.sandbox });

    if (path === '/api/admin/session' && method === 'GET') return json({ required: auth.enabled, signedIn: auth.isSignedIn(req.headers.get('cookie')) });
    if (path === '/api/admin/login' && method === 'POST') return auth.login(req, await readJson(req));
    if (path === '/api/admin/logout' && method === 'POST') return auth.logout(req);
    if (path.startsWith('/api/admin/')) {
      if (!auth.isSignedIn(req.headers.get('cookie'))) return json({ error: 'Sign in required.' }, 401);
      return admin(req, path, url);
    }
    return json({ error: 'Not found.' }, 404);
  }

  return async (req) => {
    try {
      return await route(req);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      const explained = explainSentError(err);
      if (explained) {
        console.error(`Sent error ${explained.code ?? ''} ${explained.requestId ?? ''}: ${explained.message}`);
        return json({ error: explained.message, requestId: explained.requestId }, explained.status);
      }
      console.error(err);
      return json({ error: 'Something went wrong on the server. Check the server log.' }, 500);
    }
  };
}
