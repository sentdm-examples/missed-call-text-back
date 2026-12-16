import type { Alerts } from './alerts';
import type { Background } from './background';
import type { Config } from './config';
import { settleWithin } from './deadline';
import { type Sent, explainSentError } from './messenger';
import { maskPhone, normalizePhone } from './phone';
import type { Call, CallPatch, CallState, Decision } from './store';
import type { Store } from './store';
import type { Texts } from './texts';
import { type Answer, type Question, decide } from './voice';

const OPEN: CallState[] = ['ringing', 'answered'];
const RECONCILE_LOCK_MS = 30_000;
const CHECK_AFTER_MS = 45_000;
const GIVE_UP_MS = 6 * 3_600_000;
// Sent allows a voice callback 2.5 seconds, including reading the body. A slow database
// (a cold Neon start, a locked SQLite file) must not use them up, so the answer waits this
// long for the call to be saved and then answers anyway (#8).
export const SAVE_DEADLINE_MS = 1_500;
const REASON_TEXT: Record<string, string> = {
  after_hours: 'after hours',
  no_phones: 'no phone to ring',
  no_answer: 'no answer',
  rejected: 'busy or declined',
  short_call: 'hung up at once',
  callback_timeout: 'the app was too slow',
  invalid_answer: 'Sent refused the app answer',
  failed: 'the call ended unanswered',
};

export interface CallEventPayload {
  call_id?: unknown;
  number?: unknown;
  duration_seconds?: unknown;
  reason?: unknown;
  updated_at?: unknown;
}

export interface Calls {
  answer(question: Question): Promise<Answer>;
  handleEvent(event: string, payload: CallEventPayload): Promise<void>;
  reconcile(): Promise<number>;
}

export function createCalls(deps: {
  store: Store;
  sent: Sent;
  config: Config;
  texts: Texts;
  alerts: Alerts;
  background: Background;
  now?: () => Date;
  saveDeadlineMs?: number;
}): Calls {
  const { store, sent, config, texts, alerts, background } = deps;
  const saveDeadlineMs = deps.saveDeadlineMs ?? SAVE_DEADLINE_MS;
  const now = deps.now ?? (() => new Date());

  const pastDecisions: Decision[] = ['after_hours', 'no_phones'];

  function afterMiss(call: Call, reason: string) {
    const caller = call.caller ? maskPhone(call.caller) : 'a hidden number';
    background(async () => {
      await alerts.notify(`missed:${call.id}`, `Missed call at ${config.businessName} from ${caller} (${REASON_TEXT[reason] ?? reason.replaceAll('_', ' ')}).`);
    });
    background(() => texts.consider(call.id));
  }

  async function settleMissed(call: Call, reason: string, patch: CallPatch) {
    const changed = await store.settleCall(call.id, OPEN, { ...patch, state: 'missed', missReason: reason });
    if (changed) afterMiss(call, reason);
  }

  async function complete(call: Call, payload: { durationSeconds: number; at: string }) {
    const ended = { durationSeconds: payload.durationSeconds, endedAt: payload.at };
    if (payload.durationSeconds >= config.answeredMinSeconds) {
      const settled = await store.settleCall(call.id, OPEN, { ...ended, state: 'ended', answeredAt: call.answeredAt ?? payload.at });
      if (settled && call.caller) await callOffEarlierTexts(call);
      if (!settled && call.state === 'missed') {
        await texts.retract(call.id, 'The call was answered, so the text was called off.');
        await store.updateCall(call.id, { ...ended, state: 'ended', missReason: null, answeredAt: payload.at, note: 'Sent reported this call as answered after it had been recorded as missed.' });
      }
      return;
    }
    await settleMissed(call, 'short_call', ended);
  }

  async function callOffEarlierTexts(call: Call) {
    for (const earlier of await store.callsFromCaller(call.caller as string, 10)) {
      if (earlier.id !== call.id && earlier.textStatus === 'scheduled') await texts.retract(earlier.id, 'The caller reached the business before the text went out.');
    }
  }

  async function fail(call: Call, reason: string | null, at: string) {
    if (call.state === 'ended') return;
    await settleMissed(call, reason ?? 'failed', { failureReason: reason, endedAt: at });
  }

  async function load(callId: string): Promise<Call | undefined> {
    const known = await store.getCall(callId);
    if (known) return known;
    const remote = await sent.getCall(callId);
    if (!remote || normalizePhone(remote.number, config.defaultCountryCode) !== config.voiceNumber) return undefined;
    const inbound = remote.direction === 'inbound';
    return store.touchCall({
      id: callId,
      number: config.voiceNumber,
      direction: inbound ? 'inbound' : 'outbound',
      caller: remote.fromKind === 'number' ? (normalizePhone(remote.fromValue, config.defaultCountryCode) ?? null) : null,
      callerKind: remote.fromKind,
      state: inbound ? 'ringing' : 'ignored',
      receivedAt: remote.startedAt ?? now().toISOString(),
    });
  }

  const seconds = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
  const moment = (value: unknown) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : now().toISOString());

  const calls: Calls = {
    async answer(question) {
      const decided = decide(question, config, now());
      const text = JSON.stringify(decided.answer);
      if (question.test || question.type !== 'call.request') return decided.answer;

      const outbound = decided.decision === 'passthrough';
      const from = question.from;
      const saving = store.saveDecision({
        id: question.callId,
        number: question.number,
        direction: question.direction === 'inbound' ? 'inbound' : 'outbound',
        caller: from.kind === 'number' ? from.number : null,
        callerKind: from.kind,
        decision: decided.decision,
        answer: text,
        state: outbound ? 'ignored' : decided.missReason ? 'missed' : 'ringing',
        missReason: decided.missReason,
        receivedAt: now().toISOString(),
      });
      const saved = (stored: Call) => {
        if (pastDecisions.includes(stored.decision) && stored.missReason && stored.state === 'missed') afterMiss(stored, stored.missReason);
      };
      const failed = (err: unknown, late: string) =>
        console.error(`Could not save call ${question.callId}, ${late}: ${err instanceof Error ? err.message : err}`);

      const result = await settleWithin(saving, saveDeadlineMs);
      if (!result.done) {
        // Answer now and let the save finish in the background. The alert and the text for an
        // after hours or no phone miss wait for the row, as they do when the save is quick. A
        // late save that fails leaves no row; a later call event fetches the call from Sent.
        background(async () => {
          try {
            saved(await saving);
          } catch (err) {
            failed(err, 'answered without it');
          }
        });
        return decided.answer;
      }
      if ('error' in result) {
        failed(result.error, 'answering anyway');
        return decided.answer;
      }
      saved(result.value);
      const stored = result.value;
      return stored.answer && stored.answer !== text ? (JSON.parse(stored.answer) as Answer) : decided.answer;
    },

    async handleEvent(event, payload) {
      if (typeof payload.call_id !== 'string' || !/^call_[A-Za-z0-9-]{8,64}$/.test(payload.call_id)) return;
      if (!['call.answered', 'call.completed', 'call.failed'].includes(event)) return;
      const number = normalizePhone(payload.number, config.defaultCountryCode);
      if (number && number !== config.voiceNumber) return;

      const call = await load(payload.call_id);
      if (call?.direction !== 'inbound' || call.state === 'ignored') return;
      const at = moment(payload.updated_at);

      if (pastDecisions.includes(call.decision)) {
        if (event === 'call.completed') await store.updateCall(call.id, { durationSeconds: seconds(payload.duration_seconds), endedAt: at });
        if (event === 'call.failed') await store.updateCall(call.id, { failureReason: typeof payload.reason === 'string' ? payload.reason : null, endedAt: at });
        return;
      }

      if (event === 'call.answered') await store.settleCall(call.id, ['ringing'], { state: 'answered', answeredAt: at });
      if (event === 'call.completed') await complete(call, { durationSeconds: seconds(payload.duration_seconds), at });
      if (event === 'call.failed') await fail(call, typeof payload.reason === 'string' && payload.reason ? payload.reason : null, at);
    },

    async reconcile() {
      const at = now();
      const grace = config.ringSeconds * 1000 + CHECK_AFTER_MS;
      const stale = await store.staleCalls(new Date(at.getTime() - grace).toISOString(), new Date(at.getTime() - RECONCILE_LOCK_MS).toISOString(), 20);
      let settled = 0;
      for (const call of stale) {
        await store.updateCall(call.id, { checkedAt: at.toISOString() });
        try {
          const remote = await sent.getCall(call.id);
          const age = at.getTime() - new Date(call.receivedAt).getTime();
          const ended = remote?.endedAt ?? at.toISOString();
          if (!remote || remote.status === 'INITIATED' || remote.status === 'RINGING' || remote.status === 'ANSWERED') {
            if (age > GIVE_UP_MS) {
              await store.settleCall(call.id, OPEN, { state: 'ended', endedAt: at.toISOString(), note: remote ? 'Sent reported no final status for this call.' : 'Sent has no record of this call.' });
              settled++;
            }
            continue;
          }
          if (remote.status === 'COMPLETED') await complete(call, { durationSeconds: seconds(remote.durationSeconds), at: ended });
          else await fail(call, remote.status === 'NO_ANSWER' ? 'no_answer' : remote.status === 'REJECTED' ? 'rejected' : (remote.failureReason ?? 'failed'), ended);
          settled++;
        } catch (err) {
          console.warn(`Could not check call ${call.id}: ${explainSentError(err)?.message ?? (err instanceof Error ? err.message : err)}`);
        }
      }
      return settled;
    },
  };
  return calls;
}
