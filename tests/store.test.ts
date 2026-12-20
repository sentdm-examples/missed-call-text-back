import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { SqliteStore } from '../src/sqlite-store';
import { EVENT_RETENTION_MS, type NewCall, openStore, type Store, type TextStatus } from '../src/store';
import { CALLER, FRONT_DESK, OTHER_CALLER, openTestStore, POSTGRES_URL, VOICE_NUMBER } from './helpers';

const ON_POSTGRES = POSTGRES_URL !== '';
const DAY = '2026-12-02';
const NEXT_DAY = '2026-12-03';
const HOUR = 3_600_000;
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

let counter = 0;
const callId = () => `call_aaaa0000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

const decision = (overrides: Partial<NewCall> = {}): NewCall => ({
  id: callId(),
  number: VOICE_NUMBER,
  direction: 'inbound',
  caller: CALLER,
  callerKind: 'number',
  decision: 'ring',
  answer: '{"action":{"action":"hangup"}}',
  state: 'ringing',
  receivedAt: iso(NOW - HOUR),
  ...overrides,
});

const touch = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  number: VOICE_NUMBER,
  direction: 'inbound' as const,
  caller: CALLER as string | null,
  callerKind: 'number',
  state: 'ringing' as const,
  receivedAt: iso(NOW - HOUR),
  ...overrides,
});

const claim = (store: Store, id: string, caller = CALLER, overrides: Record<string, unknown> = {}) =>
  store.claimText({ callId: id, caller, now: new Date(NOW - HOUR), windowMs: 12 * HOUR, day: DAY, dailyCap: 200, ...overrides });

const missed = async (store: Store, overrides: Partial<NewCall> = {}) => {
  const call = await store.saveDecision(decision({ state: 'missed', missReason: 'no_answer', ...overrides }));
  return call.id;
};

/** A missed call with a sent text that has the given message status. */
async function texted(store: Store, messageId: string, status: TextStatus = 'queued', overrides: Partial<NewCall> = {}) {
  const id = await missed(store, overrides);
  const caller = overrides.caller ?? CALLER;
  assert.equal(await claim(store, id, caller ?? CALLER), 'claimed');
  assert.equal(await store.startSending(id, iso(NOW)), true);
  await store.recordSent(id, messageId, status === 'scheduled' ? 'scheduled' : 'queued', status === 'scheduled' ? iso(NOW - 60_000) : null);
  if (status !== 'queued' && status !== 'scheduled') await store.setMessageStatus(messageId, status);
  return id;
}

const rawDb = (store: Store) => (store as unknown as { db: { run(sql: string, params?: unknown[]): Promise<number>; all<T>(sql: string, params?: unknown[]): Promise<T[]> } }).db;

let store: Store;
beforeEach(async () => {
  store = await openTestStore();
});

describe('saveDecision', () => {
  test('a new decision is stored with one attempt and no text', async () => {
    const saved = await store.saveDecision(decision({ id: 'call_bbbb0000-0000-4000-8000-000000000001' }));
    assert.equal(saved.id, 'call_bbbb0000-0000-4000-8000-000000000001');
    assert.equal(saved.attempts, 1);
    assert.equal(saved.decision, 'ring');
    assert.equal(saved.state, 'ringing');
    assert.equal(saved.caller, CALLER);
    assert.equal(saved.textStatus, 'none');
    assert.equal(saved.textAttempts, 0);
  });

  test('a retried question returns the stored row and counts the attempt', async () => {
    const input = decision();
    await store.saveDecision(input);
    const again = await store.saveDecision({ ...input, decision: 'after_hours', answer: '{"different":true}', state: 'ringing' });
    assert.equal(again.attempts, 2);
    assert.equal(again.decision, 'ring');
    assert.equal(again.answer, input.answer);
  });

  test('a decision fills a row that an event created first', async () => {
    const id = callId();
    const touched = await store.touchCall(touch(id, { caller: null, callerKind: 'unknown' }));
    assert.equal(touched.attempts, 0);
    assert.equal(touched.decision, 'unknown');
    assert.equal(touched.answer, null);
    const filled = await store.saveDecision(decision({ id }));
    assert.equal(filled.attempts, 1);
    assert.equal(filled.decision, 'ring');
    assert.equal(filled.answer, '{"action":{"action":"hangup"}}');
    assert.equal(filled.caller, CALLER);
    assert.equal(filled.callerKind, 'number');
  });

  test('a decision keeps the caller that an event already stored', async () => {
    const id = callId();
    await store.touchCall(touch(id, { caller: OTHER_CALLER }));
    const filled = await store.saveDecision(decision({ id, caller: CALLER }));
    assert.equal(filled.caller, OTHER_CALLER);
  });

  test('a missed decision moves a touched row to missed with its reason', async () => {
    const id = callId();
    await store.touchCall(touch(id));
    const filled = await store.saveDecision(decision({ id, decision: 'after_hours', state: 'missed', missReason: 'after_hours' }));
    assert.equal(filled.state, 'missed');
    assert.equal(filled.missReason, 'after_hours');
  });

  test('a ringing decision does not move a row that an event already marked answered', async () => {
    const id = callId();
    await store.touchCall(touch(id, { state: 'answered' }));
    const filled = await store.saveDecision(decision({ id, state: 'ringing' }));
    assert.equal(filled.state, 'answered');
  });

  test('an ignored decision applies to a touched row', async () => {
    const id = callId();
    await store.touchCall(touch(id));
    const filled = await store.saveDecision(decision({ id, decision: 'passthrough', state: 'ignored', direction: 'outbound' }));
    assert.equal(filled.state, 'ignored');
    assert.equal(filled.direction, 'outbound');
  });

  test('a second decision on a filled row only counts the attempt', async () => {
    const input = decision();
    await store.saveDecision(input);
    await store.saveDecision(input);
    const third = await store.saveDecision(input);
    assert.equal(third.attempts, 3);
  });
});

describe('touchCall', () => {
  test('creates a row with decision unknown, no answer and no attempts', async () => {
    const touched = await store.touchCall(touch(callId()));
    assert.equal(touched.decision, 'unknown');
    assert.equal(touched.answer, null);
    assert.equal(touched.attempts, 0);
    assert.equal(touched.state, 'ringing');
  });

  test('a second touch leaves the stored row as it was', async () => {
    const id = callId();
    await store.touchCall(touch(id));
    const again = await store.touchCall(touch(id, { state: 'ended', receivedAt: iso(NOW) }));
    assert.equal(again.state, 'ringing');
    assert.equal(again.receivedAt, iso(NOW - HOUR));
  });

  test('a touch fills a missing caller', async () => {
    const id = callId();
    await store.touchCall(touch(id, { caller: null, callerKind: 'unknown' }));
    const again = await store.touchCall(touch(id, { caller: CALLER, callerKind: 'number' }));
    assert.equal(again.caller, CALLER);
    assert.equal(again.callerKind, 'number');
  });

  test('a touch does not replace a caller that is already there', async () => {
    const id = callId();
    await store.touchCall(touch(id, { caller: CALLER }));
    const again = await store.touchCall(touch(id, { caller: OTHER_CALLER }));
    assert.equal(again.caller, CALLER);
  });
});

describe('claimText', () => {
  test('the first claim wins and marks the call pending', async () => {
    const id = await missed(store);
    assert.equal(await claim(store, id), 'claimed');
    const call = await store.getCall(id);
    assert.equal(call?.textStatus, 'pending');
    assert.equal(await store.dailyCount(DAY), 1);
  });

  test('a second claim on the same call answers already', async () => {
    const id = await missed(store);
    await claim(store, id);
    assert.equal(await claim(store, id), 'already');
    assert.equal(await store.dailyCount(DAY), 1);
  });

  test('a claim on a call that does not exist answers already', async () => {
    assert.equal(await claim(store, callId()), 'already');
  });

  test('a second call from the same caller inside the window answers window', async () => {
    const first = await missed(store);
    const second = await missed(store);
    await claim(store, first);
    assert.equal(await claim(store, second), 'window');
  });

  test('a refused window claim leaves the call at none and the day count unchanged', async () => {
    const first = await missed(store);
    const second = await missed(store);
    await claim(store, first);
    await claim(store, second);
    const call = await store.getCall(second);
    assert.equal(call?.textStatus, 'none');
    assert.equal(await store.dailyCount(DAY), 1);
  });

  test('a claim for a different caller is not affected by the window', async () => {
    const first = await missed(store);
    const second = await missed(store, { caller: OTHER_CALLER });
    assert.equal(await claim(store, first), 'claimed');
    assert.equal(await claim(store, second, OTHER_CALLER), 'claimed');
  });

  test('the window ends exactly at the window length', async () => {
    const first = await missed(store);
    const atEdge = await missed(store);
    await claim(store, first, CALLER, { now: new Date(NOW), windowMs: HOUR });
    assert.equal(await claim(store, atEdge, CALLER, { now: new Date(NOW + HOUR), windowMs: HOUR }), 'claimed');
  });

  test('one millisecond before the window ends the claim is refused', async () => {
    const first = await missed(store);
    const early = await missed(store);
    await claim(store, first, CALLER, { now: new Date(NOW), windowMs: HOUR });
    assert.equal(await claim(store, early, CALLER, { now: new Date(NOW + HOUR - 1), windowMs: HOUR }), 'window');
  });

  test('a claim after the window moves the claim to the new call', async () => {
    const first = await missed(store);
    const later = await missed(store);
    const after = await missed(store);
    await claim(store, first, CALLER, { now: new Date(NOW), windowMs: HOUR });
    await claim(store, later, CALLER, { now: new Date(NOW + 2 * HOUR), windowMs: HOUR });
    assert.equal(await claim(store, after, CALLER, { now: new Date(NOW + 2 * HOUR + 1000), windowMs: HOUR }), 'window');
  });

  test('the daily cap refuses the call after the cap is used', async () => {
    const calls = [await missed(store), await missed(store, { caller: OTHER_CALLER }), await missed(store, { caller: FRONT_DESK })];
    assert.equal(await claim(store, calls[0] as string, CALLER, { dailyCap: 2 }), 'claimed');
    assert.equal(await claim(store, calls[1] as string, OTHER_CALLER, { dailyCap: 2 }), 'claimed');
    assert.equal(await claim(store, calls[2] as string, FRONT_DESK, { dailyCap: 2 }), 'cap');
    assert.equal(await store.dailyCount(DAY), 2);
  });

  test('a capped call stays at none and does not hold the window for its caller', async () => {
    const first = await missed(store);
    const capped = await missed(store, { caller: OTHER_CALLER });
    await claim(store, first, CALLER, { dailyCap: 1 });
    assert.equal(await claim(store, capped, OTHER_CALLER, { dailyCap: 1 }), 'cap');
    assert.equal((await store.getCall(capped))?.textStatus, 'none');
    assert.equal(await claim(store, capped, OTHER_CALLER, { dailyCap: 5 }), 'claimed');
  });

  test('a new day starts a new count', async () => {
    const today = await missed(store);
    const tomorrow = await missed(store, { caller: OTHER_CALLER });
    assert.equal(await claim(store, today, CALLER, { dailyCap: 1 }), 'claimed');
    assert.equal(await claim(store, tomorrow, OTHER_CALLER, { dailyCap: 1, day: NEXT_DAY }), 'claimed');
    assert.equal(await store.dailyCount(DAY), 1);
    assert.equal(await store.dailyCount(NEXT_DAY), 1);
  });

  test('a day without claims counts zero', async () => {
    assert.equal(await store.dailyCount('2020-01-01'), 0);
  });

  test('a claim clears an earlier skip reason', async () => {
    const id = await missed(store);
    await store.updateCall(id, { textSkipReason: 'recent_text' });
    await claim(store, id);
    assert.equal((await store.getCall(id))?.textSkipReason, null);
  });
});

describe('releaseText', () => {
  test('releasing the claim lets the caller be claimed again at once', async () => {
    const first = await missed(store);
    const second = await missed(store);
    await claim(store, first);
    await store.releaseText(first);
    assert.equal(await claim(store, second), 'claimed');
  });

  test('releasing a call that does not hold the claim keeps the window', async () => {
    const first = await missed(store);
    const second = await missed(store);
    await claim(store, first);
    await store.releaseText(second);
    assert.equal(await claim(store, second), 'window');
  });
});

describe('text sending steps', () => {
  test('startSending moves a pending text to sending and counts the attempt', async () => {
    const id = await missed(store);
    await claim(store, id);
    assert.equal(await store.startSending(id, iso(NOW - HOUR)), true);
    const call = await store.getCall(id);
    assert.equal(call?.textStatus, 'sending');
    assert.equal(call?.textAttempts, 1);
  });

  test('startSending refuses a call whose text is not pending', async () => {
    const id = await missed(store);
    assert.equal(await store.startSending(id, iso(NOW + HOUR)), false);
  });

  test('startSending refuses a sending text that is not stale', async () => {
    const id = await missed(store);
    await claim(store, id);
    await store.startSending(id, iso(NOW - HOUR));
    assert.equal(await store.startSending(id, iso(NOW - HOUR)), false);
    assert.equal((await store.getCall(id))?.textAttempts, 1);
  });

  test('startSending takes over a sending text that is stale', async () => {
    const id = await missed(store);
    await claim(store, id);
    await store.startSending(id, iso(NOW - HOUR));
    assert.equal(await store.startSending(id, iso(NOW + HOUR)), true);
    assert.equal((await store.getCall(id))?.textAttempts, 2);
  });

  test('startSending refuses a text that was already sent', async () => {
    const id = await texted(store, 'msg-sent-1');
    assert.equal(await store.startSending(id, iso(NOW + HOUR)), false);
  });

  test('retryText moves a sending text back to pending with the reason', async () => {
    const id = await missed(store);
    await claim(store, id);
    await store.startSending(id, iso(NOW - HOUR));
    await store.retryText(id, 'Sent is busy');
    const call = await store.getCall(id);
    assert.equal(call?.textStatus, 'pending');
    assert.equal(call?.textReason, 'Sent is busy');
  });

  test('retryText does not touch a text that is not sending', async () => {
    const id = await texted(store, 'msg-sent-2');
    await store.retryText(id, 'late');
    assert.equal((await store.getCall(id))?.textStatus, 'queued');
  });

  test('recordSent stores the message id and the new status on a sending text', async () => {
    const id = await missed(store);
    await claim(store, id);
    await store.startSending(id, iso(NOW - HOUR));
    await store.recordSent(id, 'msg-1', 'scheduled', iso(NOW + HOUR));
    const call = await store.getCall(id);
    assert.equal(call?.textMessageId, 'msg-1');
    assert.equal(call?.textStatus, 'scheduled');
    assert.equal(call?.textSendAt, iso(NOW + HOUR));
  });

  test('recordSent does not overwrite a status that a webhook already moved on', async () => {
    const id = await texted(store, 'msg-2');
    await store.setMessageStatus('msg-2', 'delivered');
    await store.recordSent(id, 'msg-2', 'queued', null);
    assert.equal((await store.getCall(id))?.textStatus, 'delivered');
  });

  test('failText marks a pending text failed with the reason', async () => {
    const id = await missed(store);
    await claim(store, id);
    await store.failText(id, 'The number cannot receive texts.');
    const call = await store.getCall(id);
    assert.equal(call?.textStatus, 'failed');
    assert.equal(call?.textReason, 'The number cannot receive texts.');
  });

  test('failText can set another final status', async () => {
    const id = await missed(store);
    await claim(store, id);
    await store.failText(id, 'called off', 'cancelled');
    assert.equal((await store.getCall(id))?.textStatus, 'cancelled');
  });

  test('failText does not touch a text that has been sent', async () => {
    const id = await texted(store, 'msg-3');
    await store.failText(id, 'too late');
    assert.equal((await store.getCall(id))?.textStatus, 'queued');
  });

  test('skipText marks a call without a text and refuses a second skip', async () => {
    const id = await missed(store);
    assert.equal(await store.skipText(id, 'opted_out'), true);
    assert.equal(await store.skipText(id, 'own_number'), false);
    const call = await store.getCall(id);
    assert.equal(call?.textStatus, 'skipped');
    assert.equal(call?.textSkipReason, 'opted_out');
  });

  test('skipText refuses a call that already has a text', async () => {
    const id = await texted(store, 'msg-4');
    assert.equal(await store.skipText(id, 'opted_out'), false);
  });

  test('setSendAt updates the send time of the message', async () => {
    const id = await texted(store, 'msg-5', 'scheduled');
    await store.setSendAt('msg-5', iso(NOW + 5 * HOUR));
    assert.equal((await store.getCall(id))?.textSendAt, iso(NOW + 5 * HOUR));
  });

  test('hasTexted is true only for a caller with a message id', async () => {
    await missed(store);
    assert.equal(await store.hasTexted(CALLER), false);
    await texted(store, 'msg-6');
    assert.equal(await store.hasTexted(CALLER), true);
    assert.equal(await store.hasTexted(OTHER_CALLER), false);
  });
});

describe('setMessageStatus', () => {
  const allowed: [TextStatus, TextStatus][] = [
    ['scheduled', 'queued'],
    ['scheduled', 'cancelled'],
    ['queued', 'processed'],
    ['processed', 'queued'],
    ['queued', 'routed'],
    ['routed', 'sent'],
    ['sent', 'delivered'],
    ['delivered', 'read'],
    ['queued', 'delivered'],
    ['queued', 'failed'],
    ['sent', 'failed'],
    ['sent', 'blocked'],
    ['sent', 'filtered'],
    ['failed', 'blocked'],
    ['failed', 'failed'],
    ['delivered', 'delivered'],
  ];
  const refused: [TextStatus, TextStatus][] = [
    ['sent', 'queued'],
    ['sent', 'processed'],
    ['routed', 'queued'],
    ['delivered', 'sent'],
    ['delivered', 'queued'],
    ['read', 'delivered'],
    ['read', 'sent'],
    ['delivered', 'failed'],
    ['delivered', 'blocked'],
    ['delivered', 'filtered'],
    ['read', 'failed'],
    ['read', 'blocked'],
    ['read', 'filtered'],
    ['failed', 'delivered'],
    ['failed', 'sent'],
    ['blocked', 'queued'],
    ['cancelled', 'queued'],
    ['cancelled', 'sent'],
  ];

  for (const [from, to] of allowed) {
    test(`${from} to ${to} is applied`, async () => {
      const id = await texted(store, 'msg-rank', from);
      const result = await store.setMessageStatus('msg-rank', to);
      assert.equal(result?.textStatus, to);
      assert.equal((await store.getCall(id))?.textStatus, to);
    });
  }

  for (const [from, to] of refused) {
    test(`${from} to ${to} is refused`, async () => {
      const id = await texted(store, 'msg-rank', from);
      assert.equal(await store.setMessageStatus('msg-rank', to), undefined);
      assert.equal((await store.getCall(id))?.textStatus, from);
    });
  }

  test('the statuses none and skipped can never be set from a webhook', async () => {
    const id = await texted(store, 'msg-7');
    assert.equal(await store.setMessageStatus('msg-7', 'none'), undefined);
    assert.equal(await store.setMessageStatus('msg-7', 'skipped'), undefined);
    assert.equal((await store.getCall(id))?.textStatus, 'queued');
  });

  test('an unknown status name changes nothing', async () => {
    const id = await texted(store, 'msg-8');
    assert.equal(await store.setMessageStatus('msg-8', 'bogus' as TextStatus), undefined);
    assert.equal((await store.getCall(id))?.textStatus, 'queued');
  });

  test('an unknown message id returns undefined', async () => {
    assert.equal(await store.setMessageStatus('msg-unknown', 'sent'), undefined);
  });

  test('the channel and the reason are stored with the status', async () => {
    await texted(store, 'msg-9');
    const call = await store.setMessageStatus('msg-9', 'failed', 'sms', 'DELIVERY_003: not a mobile phone');
    assert.equal(call?.textChannel, 'sms');
    assert.equal(call?.textReason, 'DELIVERY_003: not a mobile phone');
  });

  test('a later status without a channel keeps the stored channel and reason', async () => {
    await texted(store, 'msg-10');
    await store.setMessageStatus('msg-10', 'sent', 'rcs', 'first');
    const call = await store.setMessageStatus('msg-10', 'delivered');
    assert.equal(call?.textChannel, 'rcs');
    assert.equal(call?.textReason, 'first');
  });
});

describe('queries for background work', () => {
  test('staleCalls lists inbound ringing calls that are old and unchecked', async () => {
    const id = (await store.saveDecision(decision({ receivedAt: iso(NOW - 2 * HOUR) }))).id;
    const found = await store.staleCalls(iso(NOW - HOUR), iso(NOW), 10);
    assert.deepEqual(
      found.map((c) => c.id),
      [id],
    );
  });

  test('staleCalls includes an answered call and a touched call', async () => {
    const answered = await store.touchCall(touch(callId(), { state: 'answered', receivedAt: iso(NOW - 2 * HOUR) }));
    const touched = await store.touchCall(touch(callId(), { receivedAt: iso(NOW - 3 * HOUR) }));
    const found = await store.staleCalls(iso(NOW - HOUR), iso(NOW), 10);
    assert.deepEqual(
      found.map((c) => c.id),
      [touched.id, answered.id],
    );
  });

  test('staleCalls skips calls that are recent, settled, outbound or not rung', async () => {
    await store.saveDecision(decision({ receivedAt: iso(NOW - 60_000) }));
    await store.saveDecision(decision({ state: 'missed', missReason: 'no_answer', receivedAt: iso(NOW - 2 * HOUR) }));
    await store.saveDecision(decision({ direction: 'outbound', decision: 'passthrough', state: 'ignored', receivedAt: iso(NOW - 2 * HOUR) }));
    await store.saveDecision(decision({ decision: 'after_hours', state: 'missed', receivedAt: iso(NOW - 2 * HOUR) }));
    await store.saveDecision(decision({ decision: 'no_phones', state: 'ringing', receivedAt: iso(NOW - 2 * HOUR) }));
    assert.deepEqual(await store.staleCalls(iso(NOW - HOUR), iso(NOW), 10), []);
  });

  test('staleCalls skips a call that was checked recently', async () => {
    const id = (await store.saveDecision(decision({ receivedAt: iso(NOW - 2 * HOUR) }))).id;
    await store.updateCall(id, { checkedAt: iso(NOW - 10_000) });
    assert.deepEqual(await store.staleCalls(iso(NOW - HOUR), iso(NOW - 30_000), 10), []);
    assert.equal((await store.staleCalls(iso(NOW - HOUR), iso(NOW), 10)).length, 1);
  });

  test('staleCalls returns the oldest first and honours the limit', async () => {
    const newer = (await store.saveDecision(decision({ receivedAt: iso(NOW - 2 * HOUR) }))).id;
    const oldest = (await store.saveDecision(decision({ receivedAt: iso(NOW - 5 * HOUR) }))).id;
    const found = await store.staleCalls(iso(NOW - HOUR), iso(NOW), 10);
    assert.deepEqual(
      found.map((c) => c.id),
      [oldest, newer],
    );
    assert.equal((await store.staleCalls(iso(NOW - HOUR), iso(NOW), 1)).length, 1);
  });

  test('unfinishedTexts lists pending and sending texts that have not moved for a while', async () => {
    const pending = await missed(store);
    await claim(store, pending, CALLER, { now: new Date(NOW - 3 * HOUR) });
    const sending = await missed(store, { caller: OTHER_CALLER });
    await claim(store, sending, OTHER_CALLER, { now: new Date(NOW - 2 * HOUR) });
    await store.startSending(sending, iso(NOW - HOUR));
    const found = await store.unfinishedTexts(iso(NOW + HOUR), 10);
    assert.deepEqual(
      found.map((c) => c.id),
      [pending, sending],
    );
    assert.deepEqual(
      (await store.unfinishedTexts(iso(NOW - 2.5 * HOUR), 10)).map((c) => c.id),
      [pending],
    );
    assert.equal((await store.unfinishedTexts(iso(NOW + HOUR), 1)).length, 1);
  });

  test('unfinishedTexts skips texts that have been sent', async () => {
    await texted(store, 'msg-11');
    assert.deepEqual(await store.unfinishedTexts(iso(NOW + HOUR), 10), []);
  });

  test('openTexts lists sent texts that have not been updated for a while', async () => {
    for (const [index, status] of (['queued', 'processed', 'routed', 'sent'] as const).entries()) {
      await texted(store, `msg-open-${index}`, status, { caller: `+141555501${50 + index}` });
    }
    const found = await store.openTexts(iso(NOW + HOUR), iso(NOW + HOUR), 10);
    assert.equal(found.length, 4);
  });

  test('openTexts skips texts that reached a final status', async () => {
    await texted(store, 'msg-12', 'delivered');
    await texted(store, 'msg-13', 'failed', { caller: OTHER_CALLER });
    await texted(store, 'msg-14', 'cancelled', { caller: FRONT_DESK });
    assert.deepEqual(await store.openTexts(iso(NOW + HOUR), iso(NOW + HOUR), 10), []);
  });

  test('openTexts lists a scheduled text only after its send time has passed', async () => {
    const due = await texted(store, 'msg-due', 'scheduled');
    const future = await texted(store, 'msg-future', 'scheduled', { caller: OTHER_CALLER });
    await store.setSendAt('msg-future', iso(NOW + 5 * HOUR));
    const found = await store.openTexts(iso(NOW + HOUR), iso(NOW), 10);
    assert.deepEqual(
      found.map((c) => c.id),
      [due],
    );
    assert.ok(!found.some((c) => c.id === future));
  });

  test('openTexts skips a text that was updated after the cutoff', async () => {
    await texted(store, 'msg-15');
    assert.deepEqual(await store.openTexts(iso(NOW - 2 * HOUR), iso(NOW + HOUR), 10), []);
  });

  test('missedWithoutText lists inbound missed calls in the time range that have no text', async () => {
    const id = await missed(store, { receivedAt: iso(NOW - 2 * HOUR) });
    const found = await store.missedWithoutText(iso(NOW - 6 * HOUR), iso(NOW - HOUR), 10);
    assert.deepEqual(
      found.map((c) => c.id),
      [id],
    );
  });

  test('missedWithoutText skips calls outside the range, with a text status, or not missed', async () => {
    await missed(store, { receivedAt: iso(NOW - 9 * HOUR) });
    await missed(store, { receivedAt: iso(NOW - 60_000) });
    const skipped = await missed(store, { receivedAt: iso(NOW - 2 * HOUR) });
    await store.skipText(skipped, 'opted_out');
    await store.saveDecision(decision({ receivedAt: iso(NOW - 2 * HOUR) }));
    await store.saveDecision(decision({ direction: 'outbound', decision: 'passthrough', state: 'missed', receivedAt: iso(NOW - 2 * HOUR) }));
    assert.deepEqual(await store.missedWithoutText(iso(NOW - 6 * HOUR), iso(NOW - HOUR), 10), []);
  });

  test('missedWithoutText honours the limit and lists the oldest first', async () => {
    const older = await missed(store, { receivedAt: iso(NOW - 4 * HOUR) });
    await missed(store, { receivedAt: iso(NOW - 2 * HOUR) });
    const found = await store.missedWithoutText(iso(NOW - 6 * HOUR), iso(NOW - HOUR), 1);
    assert.deepEqual(
      found.map((c) => c.id),
      [older],
    );
  });
});

describe('calls', () => {
  test('listCalls returns the newest first', async () => {
    const a = (await store.saveDecision(decision({ receivedAt: iso(NOW - 3 * HOUR) }))).id;
    const b = (await store.saveDecision(decision({ receivedAt: iso(NOW - HOUR) }))).id;
    const c = (await store.saveDecision(decision({ receivedAt: iso(NOW - 2 * HOUR) }))).id;
    assert.deepEqual(
      (await store.listCalls(10)).map((x) => x.id),
      [b, c, a],
    );
  });

  test('listCalls breaks a tie on the received time by id, highest first', async () => {
    const same = iso(NOW - HOUR);
    const a = (await store.saveDecision(decision({ id: 'call_cccc0000-0000-4000-8000-000000000001', receivedAt: same }))).id;
    const b = (await store.saveDecision(decision({ id: 'call_cccc0000-0000-4000-8000-000000000002', receivedAt: same }))).id;
    assert.deepEqual(
      (await store.listCalls(10)).map((x) => x.id),
      [b, a],
    );
  });

  test('listCalls honours the limit', async () => {
    for (let i = 0; i < 5; i++) await store.saveDecision(decision({ receivedAt: iso(NOW - i * 1000) }));
    assert.equal((await store.listCalls(3)).length, 3);
  });

  test('callsFromCaller lists only that caller, newest first, with a limit', async () => {
    const old = (await store.saveDecision(decision({ receivedAt: iso(NOW - 3 * HOUR) }))).id;
    const recent = (await store.saveDecision(decision({ receivedAt: iso(NOW - HOUR) }))).id;
    await store.saveDecision(decision({ caller: OTHER_CALLER }));
    assert.deepEqual(
      (await store.callsFromCaller(CALLER, 10)).map((x) => x.id),
      [recent, old],
    );
    assert.equal((await store.callsFromCaller(CALLER, 1)).length, 1);
  });

  test('getCall returns undefined for an unknown id', async () => {
    assert.equal(await store.getCall('call_unknown'), undefined);
  });

  test('updateCall changes only the fields in the patch', async () => {
    const id = (await store.saveDecision(decision())).id;
    await store.updateCall(id, { note: 'checked', durationSeconds: 12 });
    const call = await store.getCall(id);
    assert.equal(call?.note, 'checked');
    assert.equal(call?.durationSeconds, 12);
    assert.equal(call?.state, 'ringing');
  });

  test('updateCall with an empty patch changes nothing', async () => {
    const id = (await store.saveDecision(decision())).id;
    await store.updateCall(id, {});
    await store.updateCall(id, { note: undefined });
    assert.equal((await store.getCall(id))?.note, null);
  });

  test('settleCall applies the patch only from an allowed state', async () => {
    const id = (await store.saveDecision(decision())).id;
    assert.equal(await store.settleCall(id, ['answered'], { state: 'ended' }), false);
    assert.equal(await store.settleCall(id, ['ringing', 'answered'], { state: 'missed', missReason: 'no_answer' }), true);
    assert.equal(await store.settleCall(id, ['ringing', 'answered'], { state: 'ended' }), false);
    assert.equal((await store.getCall(id))?.state, 'missed');
  });
});

describe('opt-outs', () => {
  test('a stored opt-out is found', async () => {
    assert.equal(await store.isOptedOut(CALLER), false);
    await store.setOptOut(CALLER, 'keyword', new Date(NOW));
    assert.equal(await store.isOptedOut(CALLER), true);
    assert.equal(await store.isOptedOut(OTHER_CALLER), false);
  });

  test('a second opt-out keeps the first source', async () => {
    await store.setOptOut(CALLER, 'keyword', new Date(NOW));
    await store.setOptOut(CALLER, 'sent_contact', new Date(NOW + 1000));
    const [entry, ...rest] = await store.listOptOuts();
    assert.equal(rest.length, 0);
    assert.equal(entry?.source, 'keyword');
  });

  test('clearing an opt-out removes it and clearing again is harmless', async () => {
    await store.setOptOut(CALLER, 'keyword', new Date(NOW));
    await store.clearOptOut(CALLER);
    await store.clearOptOut(CALLER);
    assert.equal(await store.isOptedOut(CALLER), false);
  });

  test('opt-outs are listed newest first', async () => {
    await store.setOptOut(CALLER, 'keyword', new Date(NOW - 1000));
    await store.setOptOut(OTHER_CALLER, 'keyword', new Date(NOW));
    assert.deepEqual(
      (await store.listOptOuts()).map((o) => o.phone),
      [OTHER_CALLER, CALLER],
    );
  });
});

describe('replies', () => {
  const reply = (overrides: Record<string, unknown> = {}) => ({
    id: `reply-${++counter}`,
    caller: CALLER,
    callId: null,
    text: 'Can I come in tomorrow morning?',
    channel: 'sms',
    kind: 'reply' as const,
    keyword: null,
    status: 'open' as const,
    messageId: `inbound-${counter}`,
    receivedAt: iso(NOW),
    ...overrides,
  });

  test('a new reply is stored and can be read back', async () => {
    const input = reply();
    assert.equal(await store.addReply(input), true);
    assert.deepEqual(await store.getReply(input.id), { ...input, handledAt: null });
  });

  test('a reply with a message id that is already stored is refused', async () => {
    const first = reply({ messageId: 'inbound-same' });
    await store.addReply(first);
    assert.equal(await store.addReply(reply({ messageId: 'inbound-same' })), false);
    assert.equal((await store.listReplies(10)).length, 1);
  });

  test('a reply with the same id is refused', async () => {
    const first = reply();
    await store.addReply(first);
    assert.equal(await store.addReply({ ...first, messageId: 'inbound-other' }), false);
  });

  test('replies without a message id are all stored', async () => {
    assert.equal(await store.addReply(reply({ messageId: null })), true);
    assert.equal(await store.addReply(reply({ messageId: null })), true);
    assert.equal((await store.listReplies(10)).length, 2);
  });

  test('marking a reply handled stores the time and reopening clears it', async () => {
    const input = reply();
    await store.addReply(input);
    const handled = await store.setReplyHandled(input.id, true, new Date(NOW));
    assert.equal(handled?.status, 'handled');
    assert.equal(handled?.handledAt, iso(NOW));
    const reopened = await store.setReplyHandled(input.id, false, new Date(NOW + 1000));
    assert.equal(reopened?.status, 'open');
    assert.equal(reopened?.handledAt, null);
  });

  test('handling a reply twice keeps the first handled time', async () => {
    const input = reply();
    await store.addReply(input);
    await store.setReplyHandled(input.id, true, new Date(NOW));
    const again = await store.setReplyHandled(input.id, true, new Date(NOW + 5000));
    assert.equal(again?.handledAt, iso(NOW));
  });

  test('reopening an open reply changes nothing', async () => {
    const input = reply();
    await store.addReply(input);
    const same = await store.setReplyHandled(input.id, false, new Date(NOW));
    assert.equal(same?.status, 'open');
  });

  test('a keyword message cannot be marked handled', async () => {
    const keyword = reply({ kind: 'keyword', keyword: 'opt_out', status: 'flagged', text: 'STOP' });
    await store.addReply(keyword);
    const result = await store.setReplyHandled(keyword.id, true, new Date(NOW));
    assert.equal(result?.status, 'flagged');
    assert.equal(result?.handledAt, null);
  });

  test('handling an unknown reply returns undefined', async () => {
    assert.equal(await store.setReplyHandled('reply-unknown', true, new Date(NOW)), undefined);
    assert.equal(await store.getReply('reply-unknown'), undefined);
  });

  test('replies are listed newest first with a limit', async () => {
    const old = reply({ receivedAt: iso(NOW - HOUR) });
    const recent = reply({ receivedAt: iso(NOW) });
    await store.addReply(old);
    await store.addReply(recent);
    assert.deepEqual(
      (await store.listReplies(10)).map((r) => r.id),
      [recent.id, old.id],
    );
    assert.equal((await store.listReplies(1)).length, 1);
  });

  test('replies can be listed by status, newest first, within the limit', async () => {
    const olderOpen = reply({ receivedAt: iso(NOW - 2 * HOUR) });
    const handled = reply({ receivedAt: iso(NOW - HOUR) });
    const newerOpen = reply({ receivedAt: iso(NOW) });
    for (const r of [olderOpen, handled, newerOpen]) await store.addReply(r);
    await store.setReplyHandled(handled.id, true, new Date(NOW));

    assert.deepEqual(
      (await store.listReplies(10, { status: 'open' })).map((r) => r.id),
      [newerOpen.id, olderOpen.id],
    );
    assert.deepEqual(
      (await store.listReplies(10, { status: 'handled' })).map((r) => r.id),
      [handled.id],
    );
    assert.deepEqual(await store.listReplies(10, { status: 'flagged' }), []);
    assert.deepEqual(
      (await store.listReplies(1, { status: 'open' })).map((r) => r.id),
      [newerOpen.id],
    );
    assert.equal((await store.listReplies(10, {})).length, 3);
  });

  test('open replies are counted in the database', async () => {
    await store.addReply(reply());
    await store.addReply(reply({ status: 'handled' }));
    await store.addReply(reply({ caller: OTHER_CALLER }));
    assert.equal(await store.countOpenReplies(), 2);
  });

  test('replies from one caller are listed newest first', async () => {
    await store.addReply(reply({ receivedAt: iso(NOW - 2 * HOUR) }));
    await store.addReply(reply({ caller: OTHER_CALLER }));
    await store.addReply(reply({ receivedAt: iso(NOW - HOUR) }));
    const found = await store.repliesFromCaller(CALLER, 10);
    assert.deepEqual(
      found.map((r) => [r.caller, r.receivedAt]),
      [
        [CALLER, iso(NOW - HOUR)],
        [CALLER, iso(NOW - 2 * HOUR)],
      ],
    );
    assert.equal((await store.repliesFromCaller(CALLER, 1)).length, 1);
  });
});

describe('call counts', () => {
  const START = '2026-12-02T05:00:00.000Z';
  const END = '2026-12-03T05:00:00.000Z';
  const setStatus = (id: string, status: string) => rawDb(store).run('UPDATE calls SET text_status = ? WHERE id = ?', [status, id]);

  test('an empty table gives zero counts', async () => {
    assert.deepEqual(await store.callCounts(START, END), {
      today: { calls: 0, missed: 0, answered: 0, texted: 0, delivered: 0, failed: 0, skipped: 0 },
      failedAllTime: 0,
    });
  });

  test('counts inbound calls received inside the range only', async () => {
    await missed(store, { receivedAt: START });
    await missed(store, { receivedAt: '2026-12-02T23:59:59.999Z' });
    await missed(store, { receivedAt: '2026-12-02T04:59:59.999Z' });
    await missed(store, { receivedAt: END });
    await missed(store, { receivedAt: '2026-12-02T12:00:00.000Z', direction: 'outbound' });
    assert.equal((await store.callCounts(START, END)).today.calls, 2);
  });

  test('counts each state and text status of the day', async () => {
    const at = { receivedAt: '2026-12-02T15:00:00.000Z' };
    await store.saveDecision(decision({ ...at, state: 'ended' }));
    await missed(store, at);
    await setStatus(await missed(store, at), 'skipped');
    await texted(store, 'msg-delivered', 'delivered', { ...at, caller: OTHER_CALLER });
    await texted(store, 'msg-read', 'read', { ...at, caller: FRONT_DESK });
    for (const status of ['failed', 'blocked', 'filtered']) await setStatus(await missed(store, at), status);
    assert.deepEqual((await store.callCounts(START, END)).today, {
      calls: 8,
      missed: 7,
      answered: 1,
      texted: 2,
      delivered: 2,
      failed: 3,
      skipped: 1,
    });
  });

  test('failed texts are counted across all days', async () => {
    await setStatus(await missed(store, { receivedAt: '2026-11-01T15:00:00.000Z' }), 'failed');
    await setStatus(await missed(store, { receivedAt: '2026-12-02T15:00:00.000Z' }), 'blocked');
    await setStatus(await missed(store, { receivedAt: '2026-12-02T15:00:00.000Z', direction: 'outbound' }), 'failed');
    const counts = await store.callCounts(START, END);
    assert.equal(counts.today.failed, 1);
    assert.equal(counts.failedAllTime, 2);
  });
});

describe('alerts', () => {
  const at = new Date(NOW);

  test('enqueueing the same id twice stores one alert', async () => {
    assert.equal(await store.enqueueAlert('missed:1', 'Missed call', at), true);
    assert.equal(await store.enqueueAlert('missed:1', 'Missed call again', at), false);
    const alerts = await store.listAlerts(10);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.text, 'Missed call');
    assert.equal(alerts[0]?.state, 'pending');
    assert.equal(alerts[0]?.attempts, 0);
  });

  test('a due alert is claimed once and not again until the lock runs out', async () => {
    await store.enqueueAlert('missed:2', 'Missed call', at);
    assert.equal((await store.claimAlerts(at, 60_000, 10)).length, 1);
    assert.equal((await store.claimAlerts(at, 60_000, 10)).length, 0);
    assert.equal((await store.claimAlerts(new Date(NOW + 59_000), 60_000, 10)).length, 0);
    assert.equal((await store.claimAlerts(new Date(NOW + 60_000), 60_000, 10)).length, 1);
  });

  test('an alert that is not due yet is not claimed', async () => {
    await store.enqueueAlert('missed:3', 'Missed call', new Date(NOW + HOUR));
    assert.equal((await store.claimAlerts(at, 60_000, 10)).length, 0);
  });

  test('claimAlerts honours the limit and takes the oldest first', async () => {
    await store.enqueueAlert('a', 'first', new Date(NOW - 3000));
    await store.enqueueAlert('b', 'second', new Date(NOW - 2000));
    await store.enqueueAlert('c', 'third', new Date(NOW - 1000));
    const claimed = await store.claimAlerts(at, 60_000, 2);
    assert.deepEqual(
      claimed.map((a) => a.id),
      ['a', 'b'],
    );
  });

  test('a delivered alert is marked sent and never claimed again', async () => {
    await store.enqueueAlert('missed:4', 'Missed call', at);
    await store.claimAlerts(at, 60_000, 10);
    await store.finishAlert('missed:4', { ok: true, at: new Date(NOW + 1000) });
    const [alert] = await store.listAlerts(10);
    assert.equal(alert?.state, 'sent');
    assert.equal(alert?.sentAt, iso(NOW + 1000));
    assert.equal(alert?.attempts, 1);
    assert.equal((await store.claimAlerts(new Date(NOW + 10 * HOUR), 60_000, 10)).length, 0);
  });

  test('a failed delivery with a retry time stays pending until that time', async () => {
    await store.enqueueAlert('missed:5', 'Missed call', at);
    await store.claimAlerts(at, 60_000, 10);
    await store.finishAlert('missed:5', { ok: false, error: 'The alert endpoint answered 500.', retryAt: new Date(NOW + 2 * 60_000) });
    const [alert] = await store.listAlerts(10);
    assert.equal(alert?.state, 'pending');
    assert.equal(alert?.attempts, 1);
    assert.equal(alert?.lastError, 'The alert endpoint answered 500.');
    assert.equal(alert?.nextAt, iso(NOW + 2 * 60_000));
    assert.equal((await store.claimAlerts(new Date(NOW + 60_000), 60_000, 10)).length, 0);
    assert.equal((await store.claimAlerts(new Date(NOW + 2 * 60_000), 60_000, 10)).length, 1);
  });

  test('a failed delivery without a retry time is marked failed for good', async () => {
    await store.enqueueAlert('missed:6', 'Missed call', at);
    await store.claimAlerts(at, 60_000, 10);
    await store.finishAlert('missed:6', { ok: false, error: 'gone', retryAt: null });
    const [alert] = await store.listAlerts(10);
    assert.equal(alert?.state, 'failed');
    assert.equal((await store.claimAlerts(new Date(NOW + 10 * HOUR), 60_000, 10)).length, 0);
  });

  test('a long error is cut to 300 characters', async () => {
    await store.enqueueAlert('missed:7', 'Missed call', at);
    await store.finishAlert('missed:7', { ok: false, error: 'x'.repeat(900), retryAt: null });
    assert.equal((await store.listAlerts(10))[0]?.lastError?.length, 300);
  });

  test('listAlerts returns the newest first with a limit', async () => {
    await store.enqueueAlert('old', 'old', new Date(NOW - 1000));
    await store.enqueueAlert('new', 'new', at);
    assert.deepEqual(
      (await store.listAlerts(10)).map((a) => a.id),
      ['new', 'old'],
    );
    assert.equal((await store.listAlerts(1)).length, 1);
  });
});

describe('events', () => {
  test('an event id is claimed once', async () => {
    assert.equal(await store.claimEvent('evt-1'), true);
    assert.equal(await store.claimEvent('evt-1'), false);
    assert.equal(await store.claimEvent('evt-2'), true);
  });

  test('a released event can be claimed again', async () => {
    await store.claimEvent('evt-3');
    await store.releaseEvent('evt-3');
    assert.equal(await store.claimEvent('evt-3'), true);
  });

  test('releasing an event that was never claimed is harmless', async () => {
    await store.releaseEvent('evt-never');
    assert.equal(await store.claimEvent('evt-never'), true);
  });
});

describe('startup', () => {
  let dir: string;
  let other: Store | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'store-test-'));
  });
  afterEach(async () => {
    await other?.close().catch(() => undefined);
    other = undefined;
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });

  const reopen = async () => {
    other = ON_POSTGRES ? await openStore({ databaseUrl: POSTGRES_URL, databasePath: '' }) : new SqliteStore(join(dir, 'calls.db'));
    return other;
  };

  test('events older than the retention period are pruned when the store opens', async () => {
    const first = await reopen();
    await rawDb(first).run('INSERT INTO seen_events (id, seen_at) VALUES (?, ?)', ['old-event', iso(Date.now() - EVENT_RETENTION_MS - 60_000)]);
    await rawDb(first).run('INSERT INTO seen_events (id, seen_at) VALUES (?, ?)', ['recent-event', iso(Date.now() - EVENT_RETENTION_MS + 60_000)]);
    await first.close();
    const second = await reopen();
    assert.equal(await second.claimEvent('old-event'), true);
    assert.equal(await second.claimEvent('recent-event'), false);
  });

  test('data written before a restart is still there afterwards', async () => {
    const first = await reopen();
    const id = (await first.saveDecision(decision())).id;
    await first.setOptOut(CALLER, 'keyword', new Date(NOW));
    await first.close();
    const second = await reopen();
    assert.equal((await second.getCall(id))?.caller, CALLER);
    assert.equal(await second.isOptedOut(CALLER), true);
  });

  test('opening the same database twice keeps one schema and does not lose rows', async () => {
    const first = await reopen();
    const id = (await first.saveDecision(decision())).id;
    const second = await openStore(ON_POSTGRES ? { databaseUrl: POSTGRES_URL, databasePath: '' } : { databaseUrl: '', databasePath: join(dir, 'calls.db') });
    try {
      assert.equal((await second.getCall(id))?.id, id);
    } finally {
      await second.close();
    }
  });

  test('a database that cannot be reached is an error', async () => {
    await assert.rejects(openStore({ databaseUrl: 'postgresql://tester@127.0.0.1:1/missing', databasePath: '' }));
  });

  test('a SQLite path in a directory that does not exist yet is created', { skip: ON_POSTGRES }, async () => {
    const path = join(dir, 'a', 'b', 'calls.db');
    const created = new SqliteStore(path);
    other = created;
    assert.equal(existsSync(join(dir, 'a', 'b')), true);
    assert.equal((await created.saveDecision(decision())).attempts, 1);
  });

  test('a SQLite path whose parent is a file is an error', { skip: ON_POSTGRES }, () => {
    const file = join(dir, 'plain-file');
    writeFileSync(file, 'not a directory');
    assert.throws(() => new SqliteStore(join(file, 'calls.db')));
  });

  test('a SQLite path in a directory that cannot be written is an error', { skip: ON_POSTGRES || process.getuid?.() === 0 }, () => {
    const locked = join(dir, 'locked');
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    assert.throws(() => new SqliteStore(join(locked, 'calls.db')));
    chmodSync(locked, 0o700);
  });

  test('a SQLite path that is a directory is an error', { skip: ON_POSTGRES }, () => {
    assert.throws(() => new SqliteStore(dir));
  });

  test('an in-memory SQLite store does not create any directory', { skip: ON_POSTGRES }, async () => {
    const memory = new SqliteStore(':memory:');
    other = memory;
    assert.equal((await memory.saveDecision(decision())).attempts, 1);
  });
});
