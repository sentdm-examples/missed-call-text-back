import { randomUUID } from 'node:crypto';
import type { Alerts } from './alerts';
import type { Config } from './config';
import { maskPhone, normalizePhone } from './phone';
import type { Texts } from './texts';
import type { ReplyKeyword, Store } from './store';

export type ReplyIntent = ReplyKeyword | 'message';

const OPT_OUT = new Set(['stop', 'stopall', 'cancel', 'unsubscribe', 'quit', 'end']);
const OPT_IN = new Set(['start', 'unstop', 'subscribe', 'yes']);
const HELP = new Set(['help', 'info']);
const CHANNELS = new Set(['sms', 'mms', 'whatsapp', 'rcs']);
const MAX_TEXT = 1000;
const PREVIEW = 120;

export function classifyReply(text: string | null | undefined): ReplyIntent {
  const normalized = (text ?? '').toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (OPT_OUT.has(normalized)) return 'opt_out';
  if (OPT_IN.has(normalized) && normalized !== 'yes') return 'opt_in';
  if (HELP.has(normalized)) return 'help';
  return 'message';
}

export interface InboundPayload {
  inbound_number?: unknown;
  message_id?: unknown;
  channel?: unknown;
  text?: unknown;
}

export interface ContactPayload {
  from?: unknown;
}

export interface Replies {
  handleInbound(payload: InboundPayload): Promise<void>;
  handleContact(event: string, payload: ContactPayload): Promise<void>;
}

export function createReplies(deps: { store: Store; config: Config; texts: Texts; alerts: Alerts; now?: () => Date }): Replies {
  const { store, config, texts, alerts } = deps;
  const now = deps.now ?? (() => new Date());

  async function optOut(phone: string, source: string) {
    await store.setOptOut(phone, source, now());
    for (const call of await store.textsToRetract(phone)) {
      await texts.retract(call.id, 'The caller opted out before the text went out.');
    }
  }

  return {
    async handleInbound(payload) {
      const phone = normalizePhone(payload.inbound_number, config.defaultCountryCode);
      if (!phone) return;
      const text = (typeof payload.text === 'string' ? payload.text.trim() : '').slice(0, MAX_TEXT);
      const intent = classifyReply(text);

      if (intent === 'opt_out') await optOut(phone, 'keyword');
      if (intent === 'opt_in') await store.clearOptOut(phone);
      if (!(await store.hasTexted(phone))) return;

      const channel = typeof payload.channel === 'string' ? payload.channel.toLowerCase() : '';
      const [latest] = await store.callsFromCaller(phone, 1);
      const keyword = intent === 'message' ? null : intent;
      const reply = {
        id: randomUUID(),
        caller: phone,
        callId: latest?.id ?? null,
        text,
        channel: CHANNELS.has(channel) ? channel : null,
        kind: keyword ? ('keyword' as const) : ('reply' as const),
        keyword,
        status: keyword ? ('flagged' as const) : ('open' as const),
        messageId: typeof payload.message_id === 'string' && payload.message_id ? payload.message_id : null,
        receivedAt: now().toISOString(),
      };
      if (!(await store.addReply(reply)) || keyword) return;
      const preview = text.length > PREVIEW ? `${text.slice(0, PREVIEW)}...` : text;
      await alerts.notify(`reply:${reply.id}`, `New reply at ${config.businessName} from ${maskPhone(phone)}: "${preview}"`);
    },

    async handleContact(event, payload) {
      const phone = normalizePhone(payload.from, config.defaultCountryCode);
      if (!phone) return;
      if (event === 'contact.opt_out') await optOut(phone, 'sent_contact');
      if (event === 'contact.opt_in') await store.clearOptOut(phone);
    },
  };
}
