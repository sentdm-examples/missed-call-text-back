import type { Config } from './config';
import { localDate, quietHoursEnd } from './hours';
import { type Sent, explainSentError } from './messenger';
import { isHiddenNumber, textableVerdict } from './phone';
import type { Call, Store, TextStatus } from './store';

const MIN_SCHEDULE_AHEAD_MS = 2 * 60_000;
const MAX_SCHEDULE_AHEAD_MS = 29 * 24 * 60 * 60_000;
const RESEND_AFTER_MS = 60_000;
const POLL_AFTER_MS = 45_000;
const MAX_ATTEMPTS = 3;
const TEXT_CHANNELS = new Set(['sms', 'mms', 'rcs', 'whatsapp']);
const KNOWN_STATUSES = new Set<string>(['scheduled', 'queued', 'processed', 'routed', 'sent', 'delivered', 'read', 'failed', 'blocked', 'filtered', 'cancelled']);
const CONSENT_CODES = new Set(['BUSINESS_004', 'ERR_CONSENT_BLOCKED']);
const OPTED_OUT_REASON = 'The caller opted out before the text went out.';

export interface StatusPayload {
  message_id?: string;
  channel?: string;
  reason?: string;
  reason_code?: string;
  scheduled_at?: string;
  outbound_number?: string;
}

export interface Texts {
  consider(callId: string): Promise<void>;
  dispatch(callId: string): Promise<void>;
  retract(callId: string, why: string): Promise<void>;
  handleStatus(event: string, payload: StatusPayload): Promise<void>;
  recover(): Promise<void>;
  syncStatuses(): Promise<void>;
}

export function createTexts(deps: { store: Store; sent: Sent; config: Config; now?: () => Date }): Texts {
  const { store, sent, config } = deps;
  const now = deps.now ?? (() => new Date());
  const lastPolled = new Map<string, number>();

  const parameters = () => ({ business_name: config.businessName, ...(config.bookingLink && { booking_link: config.bookingLink }) });

  async function allowedByContact(caller: string): Promise<string | undefined> {
    if (config.sandbox) return undefined;
    try {
      const info = await sent.contact(caller);
      if (!info) return undefined;
      if (info.optOut) {
        await store.setOptOut(caller, 'sent_contact', now());
        return 'opted_out';
      }
      if (info.channels.length > 0 && !info.channels.some((c) => TEXT_CHANNELS.has(c))) return 'not_textable';
    } catch (err) {
      console.warn(`Could not read the Sent contact for a caller, sending anyway: ${explainSentError(err)?.message ?? (err instanceof Error ? err.message : err)}`);
    }
    return undefined;
  }

  async function reasonToSkip(call: Call): Promise<string | undefined> {
    const caller = call.caller;
    if (call.direction !== 'inbound') return 'not_inbound';
    if (call.callerKind === 'anonymous') return 'hidden_number';
    if (!caller) return 'unknown_caller';
    if (isHiddenNumber(caller)) return 'hidden_number';
    const verdict = textableVerdict(caller);
    if (!verdict.ok) return verdict.reason;
    if (config.ownNumbers.includes(caller)) return 'own_number';
    if (await store.isOptedOut(caller)) return 'opted_out';
    return allowedByContact(caller);
  }

  const texts: Texts = {
    async consider(callId) {
      const call = await store.getCall(callId);
      if (call?.textStatus !== 'none' || call.state !== 'missed') return;

      const skip = await reasonToSkip(call);
      if (skip) {
        await store.skipText(callId, skip, now());
        return;
      }

      const moment = now();
      const claim = await store.claimText({
        callId,
        caller: call.caller as string,
        now: moment,
        windowMs: config.textWindowHours * 3_600_000,
        day: localDate(moment, config.timezone),
        dailyCap: config.dailyTextCap,
      });
      if (claim === 'already') return;
      if (claim === 'window') {
        await store.skipText(callId, 'recent_text', now());
        return;
      }
      if (claim === 'cap') {
        await store.skipText(callId, 'daily_cap', now());
        return;
      }
      await texts.dispatch(callId);
    },

    async dispatch(callId) {
      if (!(await store.startSending(callId, new Date(now().getTime() - RESEND_AFTER_MS).toISOString(), now()))) return;
      const call = await store.getCall(callId);
      if (!call?.caller) return;
      if (call.textAttempts > MAX_ATTEMPTS) {
        if (await store.failText(callId, call.textReason ?? 'Sent did not accept the text after three attempts.', 'failed', now())) await store.refundCap(callId);
        await store.releaseText(callId);
        return;
      }
      if (await store.isOptedOut(call.caller)) {
        if (await store.failText(callId, OPTED_OUT_REASON, 'cancelled', now())) await store.refundCap(callId);
        await store.releaseText(callId);
        return;
      }

      const moment = now();
      const quietEnd = quietHoursEnd(moment, config.timezone, config.quiet);
      const sendAt = quietEnd ? new Date(Math.min(Math.max(quietEnd.getTime(), moment.getTime() + MIN_SCHEDULE_AHEAD_MS), moment.getTime() + MAX_SCHEDULE_AHEAD_MS)) : undefined;

      let messageId: string;
      try {
        messageId = await sent.send({
          to: call.caller,
          template: { name: config.bookingLink ? config.templateName : config.templateNoLinkName, parameters: parameters() },
          ...(sendAt && { scheduledAt: sendAt }),
          idempotencyKey: `missed-call-${callId}`,
          from: call.number,
        });
      } catch (err) {
        const explained = explainSentError(err);
        const reason = explained?.message ?? (err instanceof Error ? err.message : 'The text could not be sent.');
        console.error(`Text-back for ${callId} failed: ${reason}`);
        const transient = !explained || explained.kind === 'offline' || explained.kind === 'rate_limit' || (explained.kind === 'other' && explained.status >= 500);
        if (transient && call.textAttempts < MAX_ATTEMPTS) {
          await store.retryText(callId, reason, now());
          return;
        }
        if (await store.failText(callId, reason, 'failed', now())) await store.refundCap(callId);
        await store.releaseText(callId);
        return;
      }
      await store.recordSent(callId, messageId, sendAt ? 'scheduled' : 'queued', sendAt?.toISOString() ?? null, now());
      if (sendAt && (await store.isOptedOut(call.caller))) await texts.retract(callId, OPTED_OUT_REASON);
    },

    async retract(callId, why) {
      const call = await store.getCall(callId);
      if (!call || (call.textStatus !== 'scheduled' && call.textStatus !== 'pending')) return;
      if (call.textStatus === 'scheduled' && call.textSendAt && new Date(call.textSendAt) <= now()) return;
      if (call.textMessageId) await sent.cancel(call.textMessageId);
      else if (call.textStatus === 'pending') {
        if (await store.failText(callId, why, 'cancelled', now())) await store.refundCap(callId);
        await store.releaseText(callId);
        return;
      }
      if (await store.setMessageStatus(call.textMessageId as string, 'cancelled', undefined, why, now())) await store.refundCap(callId);
      await store.releaseText(callId);
    },

    async handleStatus(event, payload) {
      const messageId = payload.message_id;
      const status = event.replace(/^message\./, '');
      if (!messageId || !KNOWN_STATUSES.has(status)) return;
      const channel = payload.channel?.toLowerCase();
      const reason = payload.reason ? (payload.reason_code ? `${payload.reason_code}: ${payload.reason}` : payload.reason) : undefined;
      const call = await store.setMessageStatus(messageId, status as TextStatus, channel && TEXT_CHANNELS.has(channel) ? channel : undefined, reason, now());
      if (status === 'scheduled' && payload.scheduled_at) await store.setSendAt(messageId, payload.scheduled_at);
      if (!call) return;
      if (status === 'filtered' && payload.reason_code && CONSENT_CODES.has(payload.reason_code) && call.caller) await store.setOptOut(call.caller, 'sent_filtered', now());
      if ((status === 'failed' || status === 'blocked' || status === 'filtered') && call.caller) {
        await store.refundCap(call.id);
        await store.releaseText(call.id);
      }
    },

    async recover() {
      const stale = await store.unfinishedTexts(new Date(now().getTime() - RESEND_AFTER_MS).toISOString(), 20);
      for (const call of stale) await texts.dispatch(call.id);

      const recent = new Date(now().getTime() - 6 * 3_600_000).toISOString();
      const settled = new Date(now().getTime() - 30_000).toISOString();
      for (const call of await store.missedWithoutText(recent, settled, 20)) await texts.consider(call.id);
    },

    async syncStatuses() {
      if (config.sandbox) return;
      const at = now();
      const open = await store.openTexts(new Date(at.getTime() - POLL_AFTER_MS).toISOString(), new Date(at.getTime() - POLL_AFTER_MS).toISOString(), 10);
      await Promise.allSettled(
        open.map(async (call) => {
          const id = call.textMessageId as string;
          if (at.getTime() - (lastPolled.get(id) ?? 0) < POLL_AFTER_MS) return;
          lastPolled.set(id, at.getTime());
          const { status, channel, reason } = await sent.status(id);
          if (!status) return;
          await texts.handleStatus(`message.${status}`, { message_id: id, ...(channel && { channel }), ...(reason && { reason }) });
        }),
      );
    },
  };
  return texts;
}
