import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { CALLER, OTHER_CALLER, createHarness, quietConsole, type Harness } from './helpers';

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

const env = { BUSINESS_HOURS: 'mon-fri 06:00-17:00', QUIET_HOURS: '21:00-08:00' };

async function missedAtSixTen(h: Harness) {
  h.at('2027-03-09T11:10:00Z');
  const callId = h.newCallId();
  await h.question({ callId });
  await h.callEvent('call.failed', callId, { reason: 'no_answer' });
  await h.settle();
  const call = await h.store.getCall(callId);
  assert.equal(call?.textStatus, 'scheduled');
  assert.equal(call?.textSendAt, '2027-03-09T13:00:00.000Z');
  return call;
}

async function answered(h: Harness, from: string) {
  const callId = h.newCallId();
  await h.question({ callId, from: { kind: 'number', number: from } });
  await h.callEvent('call.answered', callId);
  await h.callEvent('call.completed', callId, { duration_seconds: 60 });
  await h.settle();
}

describe('a caller who is answered while an earlier text is still scheduled', () => {
  test('the scheduled text is called off', async () => {
    const h = await createHarness(env);
    const first = await missedAtSixTen(h);
    h.at('2027-03-09T11:30:00Z');
    await answered(h, CALLER);
    assert.deepEqual(h.sent.cancels, [first?.textMessageId]);
    assert.equal((await h.store.getCall(first?.id as string))?.textStatus, 'cancelled');
  });

  test('the scheduled text is called off after ten newer calls', async () => {
    const h = await createHarness(env);
    const first = await missedAtSixTen(h);
    for (let i = 1; i <= 10; i++) {
      h.at(`2027-03-09T11:${10 + i}:00Z`);
      const callId = h.newCallId();
      await h.question({ callId });
      await h.callEvent('call.failed', callId, { reason: 'no_answer' });
      await h.settle();
    }
    h.at('2027-03-09T11:30:00Z');
    await answered(h, CALLER);
    assert.deepEqual(h.sent.cancels, [first?.textMessageId]);
    assert.equal((await h.store.getCall(first?.id as string))?.textStatus, 'cancelled');
  });

  test('a text whose release time has passed is left alone', async () => {
    const h = await createHarness(env);
    const first = await missedAtSixTen(h);
    h.at('2027-03-09T13:30:00Z');
    await answered(h, CALLER);
    assert.deepEqual(h.sent.cancels, []);
    assert.equal((await h.store.getCall(first?.id as string))?.textStatus, 'scheduled');
  });

  test('another caller keeps the scheduled text', async () => {
    const h = await createHarness(env);
    const first = await missedAtSixTen(h);
    h.at('2027-03-09T11:30:00Z');
    await answered(h, OTHER_CALLER);
    assert.deepEqual(h.sent.cancels, []);
    assert.equal((await h.store.getCall(first?.id as string))?.textStatus, 'scheduled');
  });

  test('the caller can be texted again after the text was called off', async () => {
    const h = await createHarness(env);
    await missedAtSixTen(h);
    h.at('2027-03-09T11:30:00Z');
    await answered(h, CALLER);
    h.at('2027-03-09T11:40:00Z');
    const callId = h.newCallId();
    await h.question({ callId });
    await h.callEvent('call.failed', callId, { reason: 'no_answer' });
    await h.settle();
    assert.equal(h.sent.sends.length, 2);
  });
});
