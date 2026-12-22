import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { Call } from '../src/store';
import { CALLER, createHarness, FRONT_DESK, type Harness, OTHER_CALLER, quietConsole, sentError, VOICE_NUMBER } from './helpers';

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

async function get(h: Harness, callId: string): Promise<Call> {
  const call = await h.store.getCall(callId);
  assert.ok(call, `call ${callId} should be stored`);
  return call;
}

type From = string | { kind: string; number?: string };

async function miss(h: Harness, from: From = CALLER, reason = 'no_answer'): Promise<string> {
  const callId = h.newCallId();
  await h.question({ callId, from: typeof from === 'string' ? { kind: 'number', number: from } : from });
  await h.callEvent('call.failed', callId, { reason });
  await h.settle();
  return callId;
}

const minutes = (count: number, from = Date.now()) => new Date(from + count * 60_000);
const hours = (count: number, from: Date) => new Date(from.getTime() + count * 3_600_000);

async function expectSkipped(h: Harness, callId: string, reason: string) {
  const call = await get(h, callId);
  assert.equal(call.state, 'missed');
  assert.equal(call.textStatus, 'skipped');
  assert.equal(call.textSkipReason, reason);
  assert.equal(h.sent.sends.length, 0);
}

describe('who is never texted', () => {
  test('an anonymous caller is skipped as hidden', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, { kind: 'anonymous' }), 'hidden_number');
  });

  test('a placeholder number that stands in for a hidden caller is skipped as hidden', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, '+266696687'), 'hidden_number');
  });

  test('a number made of one repeated digit is skipped as hidden', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, '+11111111111'), 'hidden_number');
  });

  test('a call with no usable caller is skipped as unknown', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, { kind: 'unknown' }), 'unknown_caller');
  });

  test('a number that Sent could not parse is skipped as unknown', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, '12'), 'unknown_caller');
  });

  test('a NANP number with an impossible area code is skipped as invalid', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, '+10005550123'), 'invalid_number');
  });

  test('a NANP number in an N11 area code is skipped as invalid', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, '+14115550123'), 'invalid_number');
  });

  test('a toll free number is skipped as not mobile', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, '+18005550123'), 'not_mobile');
  });

  test('another toll free prefix is skipped as not mobile', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, '+18335550123'), 'not_mobile');
  });

  test('a premium rate number is skipped as not mobile', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, '+19005550123'), 'not_mobile');
  });

  test('a United Kingdom landline is skipped as not mobile', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, '+442079460123'), 'not_mobile');
  });

  test('a United Kingdom mobile number is texted', async () => {
    const h = await createHarness();
    const callId = await miss(h, '+447700900123');
    assert.equal((await get(h, callId)).textStatus, 'queued');
    assert.equal(h.sent.sends[0]?.request.to, '+447700900123');
  });

  test('an Australian landline is skipped as not mobile', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, '+61291234567'), 'not_mobile');
  });

  test('the business voice number is skipped as an own number', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, VOICE_NUMBER), 'own_number');
  });

  test('the forwarding phone is skipped as an own number', async () => {
    const h = await createHarness();
    await expectSkipped(h, await miss(h, FRONT_DESK), 'own_number');
  });

  test('a number in OWN_NUMBERS is skipped as an own number', async () => {
    const h = await createHarness({ OWN_NUMBERS: '+14155550199, +14155550198' });
    await expectSkipped(h, await miss(h, '+14155550198'), 'own_number');
  });

  test('a skipped call does not use the daily allowance', async () => {
    const h = await createHarness();
    h.at('2026-12-02T15:00:00Z');
    await miss(h, { kind: 'anonymous' });
    await miss(h, '+18005550123');
    assert.equal(await h.store.dailyCount('2026-12-02'), 0);
  });

  test('a skipped call does not claim the window for that caller', async () => {
    const h = await createHarness();
    const first = await miss(h, VOICE_NUMBER);
    assert.equal((await get(h, first)).textSkipReason, 'own_number');
    assert.equal(await h.store.hasTexted(VOICE_NUMBER), false);
  });
});

describe('opt outs', () => {
  test('a caller who replied STOP is skipped on the next missed call', async () => {
    const h = await createHarness();
    await miss(h);
    await h.inbound('STOP');
    assert.equal(await h.store.isOptedOut(CALLER), true);
    h.at(hours(13, new Date()));
    const next = await miss(h);
    const call = await get(h, next);
    assert.equal(call.textStatus, 'skipped');
    assert.equal(call.textSkipReason, 'opted_out');
    assert.equal(h.sent.sends.length, 1);
  });

  test('a caller who opted out is skipped even without a recent text', async () => {
    const h = await createHarness();
    await h.store.setOptOut(CALLER, 'keyword', new Date());
    await expectSkipped(h, await miss(h), 'opted_out');
  });

  test('a caller who opted in again is texted', async () => {
    const h = await createHarness();
    await h.store.setOptOut(CALLER, 'keyword', new Date());
    await h.store.clearOptOut(CALLER);
    await miss(h);
    assert.equal(h.sent.sends.length, 1);
  });

  test('an opt out in the Sent contact skips the text', async () => {
    const h = await createHarness();
    h.sent.contacts.set(CALLER, { optOut: true, channels: ['sms'] });
    await expectSkipped(h, await miss(h), 'opted_out');
  });

  test('an opt out found in the Sent contact is stored locally', async () => {
    const h = await createHarness();
    h.sent.contacts.set(CALLER, { optOut: true, channels: ['sms'] });
    await miss(h);
    assert.equal(await h.store.isOptedOut(CALLER), true);
    const [entry] = await h.store.listOptOuts();
    assert.equal(entry?.source, 'sent_contact');
  });

  test('a contact without any text channel is skipped as not textable', async () => {
    const h = await createHarness();
    h.sent.contacts.set(CALLER, { optOut: false, channels: ['voice', 'email'] });
    await expectSkipped(h, await miss(h), 'not_textable');
  });

  test('a contact that can use only whatsapp is texted', async () => {
    const h = await createHarness();
    h.sent.contacts.set(CALLER, { optOut: false, channels: ['whatsapp'] });
    await miss(h);
    assert.equal(h.sent.sends.length, 1);
  });

  test('a contact with an empty channel list is texted', async () => {
    const h = await createHarness();
    h.sent.contacts.set(CALLER, { optOut: false, channels: [] });
    await miss(h);
    assert.equal(h.sent.sends.length, 1);
  });

  test('a caller that Sent does not know yet is texted', async () => {
    const h = await createHarness();
    await miss(h);
    assert.deepEqual(h.sent.contactLookups, [CALLER]);
    assert.equal(h.sent.sends.length, 1);
  });

  test('a failed contact lookup does not stop the text', async () => {
    const h = await createHarness();
    h.sent.contactFailure = sentError(503, 'Sent is down');
    const callId = await miss(h);
    assert.equal((await get(h, callId)).textStatus, 'queued');
    assert.equal(h.sent.sends.length, 1);
  });

  test('a network error in the contact lookup does not stop the text', async () => {
    const h = await createHarness();
    h.sent.contactFailure = new Error('socket hang up');
    await miss(h);
    assert.equal(h.sent.sends.length, 1);
  });

  test('a local opt out is checked before the contact lookup', async () => {
    const h = await createHarness();
    await h.store.setOptOut(CALLER, 'keyword', new Date());
    await miss(h);
    assert.deepEqual(h.sent.contactLookups, []);
  });

  test('an opt out recorded by a blocked message event skips the next call', async () => {
    const h = await createHarness();
    const first = await miss(h);
    const messageId = (await get(h, first)).textMessageId as string;
    await h.messageEvent('message.filtered', messageId, { reason: 'Contact opted out', reason_code: 'BUSINESS_004' });
    assert.equal(await h.store.isOptedOut(CALLER), true);
    h.at(hours(13, new Date()));
    const next = await miss(h);
    assert.equal((await get(h, next)).textSkipReason, 'opted_out');
  });
});

describe('once per caller in a window', () => {
  test('a second call 11 hours 59 minutes later is skipped', async () => {
    const h = await createHarness();
    const start = new Date('2026-12-02T15:00:00Z');
    h.at(start);
    await miss(h);
    h.at(minutes(11 * 60 + 59, start.getTime()));
    const second = await miss(h);
    const call = await get(h, second);
    assert.equal(call.textSkipReason, 'recent_text');
    assert.equal(h.sent.sends.length, 1);
  });

  test('a second call exactly 12 hours later is texted', async () => {
    const h = await createHarness();
    const start = new Date('2026-12-02T15:00:00Z');
    h.at(start);
    await miss(h);
    h.at(hours(12, start));
    const second = await miss(h);
    assert.equal((await get(h, second)).textStatus, 'queued');
    assert.equal(h.sent.sends.length, 2);
  });

  test('TEXT_WINDOW_HOURS=1 allows another text after 61 minutes and not after 59', async () => {
    const h = await createHarness({ TEXT_WINDOW_HOURS: '1' });
    const start = new Date('2026-12-02T15:00:00Z');
    h.at(start);
    await miss(h);
    h.at(minutes(59, start.getTime()));
    await miss(h);
    assert.equal(h.sent.sends.length, 1);
    h.at(minutes(61, start.getTime()));
    await miss(h);
    assert.equal(h.sent.sends.length, 2);
  });

  test('TEXT_WINDOW_HOURS=24 keeps a caller quiet for a full day', async () => {
    const h = await createHarness({ TEXT_WINDOW_HOURS: '24' });
    const start = new Date('2026-12-02T15:00:00Z');
    h.at(start);
    await miss(h);
    h.at(hours(23, start));
    await miss(h);
    assert.equal(h.sent.sends.length, 1);
    h.at(hours(24, start));
    await miss(h);
    assert.equal(h.sent.sends.length, 2);
  });

  test('a fractional window of 0.05 hours lasts three minutes', async () => {
    const h = await createHarness({ TEXT_WINDOW_HOURS: '0.05' });
    const start = new Date('2026-12-02T15:00:00Z');
    h.at(start);
    await miss(h);
    h.at(minutes(2, start.getTime()));
    await miss(h);
    assert.equal(h.sent.sends.length, 1);
    h.at(minutes(3, start.getTime()));
    await miss(h);
    assert.equal(h.sent.sends.length, 2);
  });

  test('the window is kept per caller', async () => {
    const h = await createHarness();
    await miss(h, CALLER);
    await miss(h, OTHER_CALLER);
    assert.deepEqual(h.sent.sends.map((s) => s.request.to), [CALLER, OTHER_CALLER]);
  });

  test('a failed send releases the window so the next call texts', async () => {
    const h = await createHarness();
    h.sent.failFor.add(CALLER);
    const first = await miss(h);
    assert.equal((await get(h, first)).textStatus, 'failed');
    h.sent.failFor.clear();
    const second = await miss(h);
    assert.equal((await get(h, second)).textStatus, 'queued');
    assert.equal(h.sent.sends.length, 1);
  });

  test('a message.failed event releases the window so the next call texts', async () => {
    const h = await createHarness();
    const first = await miss(h);
    await h.messageEvent('message.failed', (await get(h, first)).textMessageId as string, { reason: 'Carrier rejected', reason_code: 'DELIVERY_003' });
    const second = await miss(h);
    assert.equal((await get(h, second)).textStatus, 'queued');
    assert.equal(h.sent.sends.length, 2);
  });

  test('a message.blocked event releases the window so the next call texts', async () => {
    const h = await createHarness();
    const first = await miss(h);
    await h.messageEvent('message.blocked', (await get(h, first)).textMessageId as string, { reason: 'Blocked', reason_code: 'DELIVERY_010' });
    await miss(h);
    assert.equal(h.sent.sends.length, 2);
  });

  test('a delivered text keeps the window closed', async () => {
    const h = await createHarness();
    const first = await miss(h);
    await h.messageEvent('message.delivered', (await get(h, first)).textMessageId as string);
    await miss(h);
    assert.equal(h.sent.sends.length, 1);
  });
});

describe('daily cap', () => {
  test('DAILY_TEXT_CAP=2 lets two callers through and skips the third', async () => {
    const h = await createHarness({ DAILY_TEXT_CAP: '2' });
    h.at('2026-12-02T15:00:00Z');
    await miss(h, CALLER);
    await miss(h, OTHER_CALLER);
    const third = await miss(h, '+14155550144');
    const call = await get(h, third);
    assert.equal(call.textStatus, 'skipped');
    assert.equal(call.textSkipReason, 'daily_cap');
    assert.equal(h.sent.sends.length, 2);
    assert.equal(await h.store.dailyCount('2026-12-02'), 2);
  });

  test('a call skipped for the window does not use the cap', async () => {
    const h = await createHarness({ DAILY_TEXT_CAP: '2' });
    h.at('2026-12-02T15:00:00Z');
    await miss(h, CALLER);
    await miss(h, CALLER);
    await miss(h, OTHER_CALLER);
    assert.equal(h.sent.sends.length, 2);
    assert.equal(await h.store.dailyCount('2026-12-02'), 2);
  });

  test('the cap resets on the next local day', async () => {
    const h = await createHarness({ DAILY_TEXT_CAP: '1' });
    h.at('2026-12-02T15:00:00Z');
    await miss(h, CALLER);
    await miss(h, OTHER_CALLER);
    assert.equal(h.sent.sends.length, 1);
    h.at('2026-12-03T15:00:00Z');
    await miss(h, OTHER_CALLER);
    assert.equal(h.sent.sends.length, 2);
    assert.equal(await h.store.dailyCount('2026-12-03'), 1);
  });

  test('the business day follows the local timezone and not UTC', async () => {
    const h = await createHarness({ DAILY_TEXT_CAP: '1' });
    h.at('2026-12-03T04:30:00Z');
    await miss(h, CALLER);
    assert.equal(await h.store.dailyCount('2026-12-02'), 1);
    h.at('2026-12-03T04:59:00Z');
    await miss(h, OTHER_CALLER);
    assert.equal(h.sent.sends.length, 1);
    h.at('2026-12-03T05:01:00Z');
    await miss(h, OTHER_CALLER);
    assert.equal(h.sent.sends.length, 2);
    assert.equal(await h.store.dailyCount('2026-12-03'), 1);
  });

  test('a cap of one with many parallel callers sends one text', async () => {
    const h = await createHarness({ DAILY_TEXT_CAP: '1' });
    const callers = ['+14155550150', '+14155550151', '+14155550152', '+14155550153', '+14155550154'];
    await Promise.all(callers.map((number) => miss(h, number)));
    assert.equal(h.sent.sends.length, 1);
  });

  test('a permanent send failure refunds the daily cap so the next caller gets texted', async () => {
    const h = await createHarness({ DAILY_TEXT_CAP: '1' });
    h.at('2026-12-07T15:00:00Z');
    h.sent.failFor.add(CALLER);
    const first = await miss(h, CALLER);
    assert.equal((await get(h, first)).textStatus, 'failed');
    assert.equal(await h.store.dailyCount('2026-12-07'), 0);
    h.sent.failFor.clear();
    const second = await miss(h, OTHER_CALLER);
    assert.equal((await get(h, second)).textStatus, 'queued');
    assert.equal(h.sent.sends.length, 1);
    assert.equal(await h.store.dailyCount('2026-12-07'), 1);
  });

  test('a cancelled scheduled text refunds the daily cap so the next caller gets texted', async () => {
    const h = await createHarness({ DAILY_TEXT_CAP: '1', QUIET_HOURS: '21:00-08:00' });
    h.at('2026-12-08T04:00:00Z'); // 23:00 America/New_York on 2026-12-07
    const first = await miss(h, CALLER);
    assert.equal((await get(h, first)).textStatus, 'scheduled');
    assert.equal(await h.store.dailyCount('2026-12-07'), 1);
    await h.inbound('STOP', CALLER);
    assert.equal((await get(h, first)).textStatus, 'cancelled');
    assert.equal(await h.store.dailyCount('2026-12-07'), 0);
    const second = await miss(h, OTHER_CALLER);
    assert.equal((await get(h, second)).textStatus, 'scheduled');
    assert.equal(await h.store.dailyCount('2026-12-07'), 1);
  });

  test('a message.failed event refunds the daily cap once and on the original counted day', async () => {
    const h = await createHarness({ DAILY_TEXT_CAP: '1' });
    h.at('2026-12-07T15:00:00Z');
    const first = await miss(h, CALLER);
    const msgId = (await get(h, first)).textMessageId as string;
    assert.equal(await h.store.dailyCount('2026-12-07'), 1);
    h.at('2026-12-08T15:00:00Z');
    await h.messageEvent('message.failed', msgId, { reason: 'Carrier rejected', reason_code: 'DELIVERY_003' });
    assert.equal(await h.store.dailyCount('2026-12-07'), 0);
    assert.equal(await h.store.dailyCount('2026-12-08'), 0);
    assert.equal(await h.store.refundCap(first), false);
    assert.equal(await h.store.dailyCount('2026-12-07'), 0);
  });
});

describe('sandbox mode', () => {
  test('sandbox mode still sends through the client', async () => {
    const h = await createHarness({ SENT_SANDBOX: 'true' });
    const callId = await miss(h);
    assert.equal(h.config.sandbox, true);
    assert.equal((await get(h, callId)).textStatus, 'queued');
    assert.equal(h.sent.sends.length, 1);
  });

  test('sandbox mode skips the contact lookup', async () => {
    const h = await createHarness({ SENT_SANDBOX: 'true' });
    h.sent.contacts.set(CALLER, { optOut: true, channels: ['sms'] });
    await miss(h);
    assert.deepEqual(h.sent.contactLookups, []);
    assert.equal(h.sent.sends.length, 1);
  });
});

describe('what is sent', () => {
  test('without a booking link the request uses the no link template and only the business name', async () => {
    const h = await createHarness();
    const callId = await miss(h);
    assert.deepEqual(h.sent.sends[0]?.request, {
      to: CALLER,
      template: { name: 'missed_call_text_back_no_link', parameters: { business_name: 'Maple Street Dental' } },
      idempotencyKey: `missed-call-${callId}`,
      from: VOICE_NUMBER,
    });
  });

  test('with a booking link the request uses the link template and both parameters', async () => {
    const h = await createHarness({ BOOKING_LINK: 'https://maplestreetdental.example/book' });
    const callId = await miss(h);
    assert.deepEqual(h.sent.sends[0]?.request, {
      to: CALLER,
      template: { name: 'missed_call_text_back', parameters: { business_name: 'Maple Street Dental', booking_link: 'https://maplestreetdental.example/book' } },
      idempotencyKey: `missed-call-${callId}`,
      from: VOICE_NUMBER,
    });
  });

  test('custom template names are used', async () => {
    const h = await createHarness({ SENT_TEMPLATE_NAME: 'dental_linked', SENT_TEMPLATE_NO_LINK_NAME: 'dental_plain' });
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.template.name, 'dental_plain');
    const link = await createHarness({ BOOKING_LINK: 'https://maplestreetdental.example/book', SENT_TEMPLATE_NAME: 'dental_linked', SENT_TEMPLATE_NO_LINK_NAME: 'dental_plain' });
    await miss(link);
    assert.equal(link.sent.sends[0]?.request.template.name, 'dental_linked');
  });

  test('the idempotency key is missed-call plus the call id', async () => {
    const h = await createHarness();
    const callId = await miss(h);
    assert.equal(h.sent.sends[0]?.request.idempotencyKey, `missed-call-${callId}`);
  });

  test('the sending number is the number that was dialed', async () => {
    const h = await createHarness();
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.from, VOICE_NUMBER);
  });

  test('an immediate text has no scheduled time', async () => {
    const h = await createHarness();
    await miss(h);
    assert.equal('scheduledAt' in (h.sent.sends[0]?.request ?? {}), false);
  });

  test('the stored call records the message id and the queued status', async () => {
    const h = await createHarness();
    const call = await get(h, await miss(h));
    assert.equal(call.textMessageId, 'msg-1');
    assert.equal(call.textStatus, 'queued');
    assert.equal(call.textSendAt, null);
    assert.equal(call.textAttempts, 1);
  });

  test('an after hours call texts at once outside quiet hours', async () => {
    const h = await createHarness({ BUSINESS_HOURS: 'mon-fri 09:00-17:00', QUIET_HOURS: '21:00-08:00' });
    h.at('2026-12-02T23:00:00Z');
    const callId = await miss(h);
    const call = await get(h, callId);
    assert.equal(call.decision, 'after_hours');
    assert.equal(call.textStatus, 'queued');
    assert.equal('scheduledAt' in (h.sent.sends[0]?.request ?? {}), false);
  });

  test('a call at 12:00 local time during quiet hours of 12:00-13:00 is scheduled to the end', async () => {
    const h = await createHarness({ QUIET_HOURS: '12:00-13:00' });
    h.at('2026-12-02T17:00:00Z');
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-12-02T18:00:00.000Z');
  });
});

describe('quiet hours', () => {
  const quiet = { QUIET_HOURS: '21:00-08:00' };

  test('a call at night is scheduled for 08:00 local time the next morning', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-03T03:00:00Z');
    const callId = await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-12-03T13:00:00.000Z');
    const call = await get(h, callId);
    assert.equal(call.textStatus, 'scheduled');
    assert.equal(call.textSendAt, '2026-12-03T13:00:00.000Z');
  });

  test('a call after midnight is scheduled for 08:00 the same morning', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-02T10:00:00Z');
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-12-02T13:00:00.000Z');
  });

  test('a call at 20:59 local time is sent at once', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-03T01:59:00Z');
    const callId = await miss(h);
    assert.equal((await get(h, callId)).textStatus, 'queued');
  });

  test('a call at 21:00 local time is scheduled', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-03T02:00:00Z');
    const callId = await miss(h);
    assert.equal((await get(h, callId)).textStatus, 'scheduled');
  });

  test('a call at 08:00 local time is sent at once', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-02T13:00:00Z');
    const callId = await miss(h);
    assert.equal((await get(h, callId)).textStatus, 'queued');
  });

  test('the scheduled time never comes earlier than two minutes ahead', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-03T12:59:00Z');
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-12-03T13:01:00.000Z');
  });

  test('the scheduled time is the window end when it is more than two minutes ahead', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-03T12:55:00Z');
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-12-03T13:00:00.000Z');
  });

  test('a summer night in New York schedules 08:00 daylight time', async () => {
    const h = await createHarness(quiet);
    h.at('2026-07-15T03:00:00Z');
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-07-15T12:00:00.000Z');
  });

  test('the night the US clocks go forward still ends at 08:00 local time', async () => {
    const h = await createHarness(quiet);
    h.at('2026-03-08T03:00:00Z');
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-03-08T12:00:00.000Z');
  });

  test('the night the US clocks go back still ends at 08:00 local time', async () => {
    const h = await createHarness(quiet);
    h.at('2026-11-01T03:00:00Z');
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-11-01T13:00:00.000Z');
  });

  test('a London night in summer ends at 08:00 British Summer Time', async () => {
    const h = await createHarness({ ...quiet, BUSINESS_TIMEZONE: 'Europe/London' });
    h.at('2026-07-15T21:30:00Z');
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-07-16T07:00:00.000Z');
  });

  test('a Berlin night in winter ends at 08:00 central European time', async () => {
    const h = await createHarness({ ...quiet, BUSINESS_TIMEZONE: 'Europe/Berlin' });
    h.at('2026-12-02T22:30:00Z');
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-12-03T07:00:00.000Z');
  });

  test('the night the European clocks go forward ends at 08:00 summer time', async () => {
    const h = await createHarness({ ...quiet, BUSINESS_TIMEZONE: 'Europe/Berlin' });
    h.at('2026-03-28T22:30:00Z');
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-03-29T06:00:00.000Z');
  });

  test('quiet hours can be turned off', async () => {
    const h = await createHarness({ QUIET_HOURS: '' });
    h.at('2026-12-03T03:00:00Z');
    const callId = await miss(h);
    assert.equal((await get(h, callId)).textStatus, 'queued');
  });

  test('a quiet window inside one day is honoured', async () => {
    const h = await createHarness({ QUIET_HOURS: '12:00-14:00' });
    h.at('2026-12-02T18:00:00Z');
    await miss(h);
    assert.equal(h.sent.sends[0]?.request.scheduledAt?.toISOString(), '2026-12-02T19:00:00.000Z');
  });

  test('a scheduled text is sent with the message.scheduled time from Sent', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-03T03:00:00Z');
    const callId = await miss(h);
    await h.messageEvent('message.scheduled', 'msg-1', { scheduled_at: '2026-12-03T13:00:07.000Z' });
    assert.equal((await get(h, callId)).textSendAt, '2026-12-03T13:00:07.000Z');
    assert.equal((await get(h, callId)).textStatus, 'scheduled');
  });
});

describe('message status events', () => {
  async function queued(h: Harness) {
    const callId = await miss(h);
    return { callId, messageId: (await get(h, callId)).textMessageId as string };
  }

  test('message.sent moves the text to sent', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    await h.messageEvent('message.sent', messageId);
    assert.equal((await get(h, callId)).textStatus, 'sent');
  });

  test('message.delivered moves the text to delivered after sent', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    await h.messageEvent('message.sent', messageId);
    await h.messageEvent('message.delivered', messageId);
    assert.equal((await get(h, callId)).textStatus, 'delivered');
  });

  test('message.read moves a delivered text to read', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    await h.messageEvent('message.delivered', messageId);
    await h.messageEvent('message.read', messageId);
    assert.equal((await get(h, callId)).textStatus, 'read');
  });

  test('a late message.queued never moves a delivered text back', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    await h.messageEvent('message.delivered', messageId);
    const late = await h.messageEvent('message.queued', messageId);
    assert.equal(late.status, 200);
    assert.equal((await get(h, callId)).textStatus, 'delivered');
  });

  test('a late message.sent never moves a delivered text back', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    await h.messageEvent('message.delivered', messageId);
    await h.messageEvent('message.sent', messageId);
    assert.equal((await get(h, callId)).textStatus, 'delivered');
  });

  test('a late message.failed does not overwrite a delivered text', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    await h.messageEvent('message.delivered', messageId);
    await h.messageEvent('message.failed', messageId, { reason: 'Late failure' });
    assert.equal((await get(h, callId)).textStatus, 'delivered');
  });

  test('message.failed stores the reason with its code', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    await h.messageEvent('message.failed', messageId, { reason: 'The number cannot receive texts.', reason_code: 'DELIVERY_003' });
    const call = await get(h, callId);
    assert.equal(call.textStatus, 'failed');
    assert.equal(call.textReason, 'DELIVERY_003: The number cannot receive texts.');
  });

  test('message.blocked stores the reason without a code', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    await h.messageEvent('message.blocked', messageId, { reason: 'Blocked by the carrier' });
    const call = await get(h, callId);
    assert.equal(call.textStatus, 'blocked');
    assert.equal(call.textReason, 'Blocked by the carrier');
  });

  test('message.filtered with BUSINESS_004 stores an opt out', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    await h.messageEvent('message.filtered', messageId, { reason: 'Contact opted out', reason_code: 'BUSINESS_004' });
    assert.equal((await get(h, callId)).textStatus, 'filtered');
    assert.equal(await h.store.isOptedOut(CALLER), true);
  });

  test('message.filtered with another code does not store an opt out', async () => {
    const h = await createHarness();
    const { messageId } = await queued(h);
    await h.messageEvent('message.filtered', messageId, { reason: 'Spam filter', reason_code: 'DELIVERY_020' });
    assert.equal(await h.store.isOptedOut(CALLER), false);
  });

  test('an event for an unknown message id answers 200 and changes nothing', async () => {
    const h = await createHarness();
    const { callId } = await queued(h);
    const res = await h.messageEvent('message.delivered', 'msg-unknown');
    assert.equal(res.status, 200);
    assert.equal((await get(h, callId)).textStatus, 'queued');
  });

  test('an event with an unknown status name is ignored', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    const res = await h.messageEvent('message.teleported', messageId);
    assert.equal(res.status, 200);
    assert.equal((await get(h, callId)).textStatus, 'queued');
  });

  test('the channel from the event is stored when it is a text channel', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    await h.messageEvent('message.sent', messageId, { channel: 'whatsapp' });
    assert.equal((await get(h, callId)).textChannel, 'whatsapp');
  });

  test('a channel that cannot carry a text is not stored', async () => {
    const h = await createHarness();
    const { callId, messageId } = await queued(h);
    await h.messageEvent('message.sent', messageId, { channel: 'voice' });
    assert.equal((await get(h, callId)).textChannel, null);
  });
});

describe('send failures', () => {
  test('a permanent error marks the text failed with the reason from Sent', async () => {
    const h = await createHarness();
    h.sent.sendFailure = sentError(400, 'The number cannot receive texts.');
    const callId = await miss(h);
    const call = await get(h, callId);
    assert.equal(call.textStatus, 'failed');
    assert.match(call.textReason ?? '', /The number cannot receive texts\./);
    assert.equal(h.sent.sendAttempts, 1);
  });

  test('a permanent error leaves the call state and the answer alone', async () => {
    const h = await createHarness();
    h.sent.sendFailure = sentError(400, 'The number cannot receive texts.');
    const callId = h.newCallId();
    const answer = await h.question({ callId });
    const failed = await h.callEvent('call.failed', callId, { reason: 'no_answer' });
    await h.settle();
    const call = await get(h, callId);
    assert.equal(failed.status, 200);
    assert.equal(call.state, 'missed');
    assert.equal(call.missReason, 'no_answer');
    const again = await h.question({ callId });
    assert.deepEqual(again.body, answer.body);
  });

  test('a permanent error is not retried by recover', async () => {
    const h = await createHarness();
    h.sent.sendFailure = sentError(400, 'The number cannot receive texts.');
    await miss(h);
    h.sent.sendFailure = undefined;
    h.at(minutes(10));
    await h.app.texts.recover();
    await h.settle();
    assert.equal(h.sent.sends.length, 0);
  });

  test('an authentication error is permanent', async () => {
    const h = await createHarness();
    h.sent.sendFailure = sentError(401, 'Invalid key');
    const callId = await miss(h);
    assert.equal((await get(h, callId)).textStatus, 'failed');
  });

  test('a network error keeps the text pending', async () => {
    const h = await createHarness();
    h.sent.sendFailure = new Error('socket hang up');
    const callId = await miss(h);
    const call = await get(h, callId);
    assert.equal(call.textStatus, 'pending');
    assert.equal(call.textAttempts, 1);
    assert.equal(call.textReason, 'socket hang up');
  });

  test('a 503 from Sent keeps the text pending', async () => {
    const h = await createHarness();
    h.sent.sendFailure = sentError(503, 'Sent is down');
    const callId = await miss(h);
    assert.equal((await get(h, callId)).textStatus, 'pending');
  });

  test('a rate limit keeps the text pending', async () => {
    const h = await createHarness();
    h.sent.sendFailure = sentError(429, 'Slow down');
    const callId = await miss(h);
    assert.equal((await get(h, callId)).textStatus, 'pending');
  });

  test('recover does not resend before the resend delay has passed', async () => {
    const h = await createHarness();
    h.sent.sendFailure = new Error('socket hang up');
    await miss(h);
    h.sent.sendFailure = undefined;
    await h.app.texts.recover();
    await h.settle();
    assert.equal(h.sent.sends.length, 0);
  });

  test('recover sends a pending text once after the delay', async () => {
    const h = await createHarness();
    h.sent.sendFailure = new Error('socket hang up');
    const callId = await miss(h);
    h.sent.sendFailure = undefined;
    h.at(minutes(2));
    await h.app.texts.recover();
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
    assert.equal(h.sent.sends[0]?.request.idempotencyKey, `missed-call-${callId}`);
    const call = await get(h, callId);
    assert.equal(call.textStatus, 'queued');
    assert.equal(call.textAttempts, 2);
  });

  test('a second recover does not send the text again', async () => {
    const h = await createHarness();
    h.sent.sendFailure = new Error('socket hang up');
    await miss(h);
    h.sent.sendFailure = undefined;
    h.at(minutes(2));
    await h.app.texts.recover();
    h.at(minutes(4));
    await h.app.texts.recover();
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
  });

  test('a 503 followed by success sends exactly one text', async () => {
    const h = await createHarness();
    h.sent.sendFailure = sentError(503, 'Sent is down');
    await miss(h);
    h.sent.sendFailure = undefined;
    h.at(minutes(2));
    await h.app.texts.recover();
    assert.equal(h.sent.sends.length, 1);
    assert.equal(h.sent.sendAttempts, 2);
  });

  test('three transient failures end as failed', async () => {
    const h = await createHarness();
    h.sent.sendFailure = new Error('socket hang up');
    const callId = await miss(h);
    h.at(minutes(2));
    await h.app.texts.recover();
    assert.equal((await get(h, callId)).textStatus, 'pending');
    h.at(minutes(4));
    await h.app.texts.recover();
    const call = await get(h, callId);
    assert.equal(call.textStatus, 'failed');
    assert.equal(h.sent.sendAttempts, 3);
    assert.equal(h.sent.sends.length, 0);
  });

  test('a text that failed for good is not tried a fourth time', async () => {
    const h = await createHarness();
    h.sent.sendFailure = new Error('socket hang up');
    await miss(h);
    for (const step of [2, 4, 6, 8]) {
      h.at(minutes(step));
      await h.app.texts.recover();
    }
    assert.equal(h.sent.sendAttempts, 3);
  });

  test('a failure after three attempts releases the window', async () => {
    const h = await createHarness();
    h.sent.sendFailure = new Error('socket hang up');
    await miss(h);
    h.at(minutes(2));
    await h.app.texts.recover();
    h.at(minutes(4));
    await h.app.texts.recover();
    h.sent.sendFailure = undefined;
    h.at(minutes(6));
    await miss(h);
    assert.equal(h.sent.sends.length, 1);
  });

  test('a send that worked but could not be recorded is repaired with the same message id', async () => {
    const h = await createHarness();
    const real = h.store.recordSent.bind(h.store);
    h.store.recordSent = async () => {
      throw new Error('database is locked');
    };
    const callId = await miss(h);
    assert.equal((await get(h, callId)).textStatus, 'sending');
    assert.equal(h.sent.sends.length, 1);
    h.store.recordSent = real;
    h.at(minutes(2));
    await h.app.texts.recover();
    await h.settle();
    const call = await get(h, callId);
    assert.equal(h.sent.sends.length, 1);
    assert.equal(h.sent.sendAttempts, 2);
    assert.equal(call.textMessageId, 'msg-1');
    assert.equal(call.textStatus, 'queued');
  });
});

describe('restart', () => {
  const fresh = async (store: Harness['store'], callId: string, receivedAt: string, state: 'missed' | 'ringing' = 'missed') => {
    await store.saveDecision({ id: callId, number: VOICE_NUMBER, direction: 'inbound', caller: CALLER, callerKind: 'number', decision: 'ring', answer: null, state, missReason: state === 'missed' ? 'no_answer' : null, receivedAt });
  };

  test('a pending text left by a stopped process is sent by the next process', async () => {
    const first = await createHarness();
    first.sent.sendFailure = new Error('socket hang up');
    const callId = await miss(first);
    const second = await createHarness({}, { store: first.store });
    second.at(minutes(2));
    await second.app.texts.recover();
    await second.settle();
    assert.equal(second.sent.sends.length, 1);
    assert.equal((await get(second, callId)).textStatus, 'queued');
  });

  test('a text left in the sending state by a stopped process is sent by the next process', async () => {
    const first = await createHarness();
    const callId = first.newCallId();
    await fresh(first.store, callId, new Date().toISOString());
    await first.store.claimText({ callId, caller: CALLER, now: new Date(), windowMs: 12 * 3_600_000, day: '2026-12-02', dailyCap: 200 });
    assert.equal(await first.store.startSending(callId, new Date(Date.now() - 60_000).toISOString()), true);
    const second = await createHarness({}, { store: first.store });
    second.at(minutes(2));
    await second.app.texts.recover();
    await second.settle();
    assert.equal(second.sent.sends.length, 1);
    assert.equal(second.sent.sends[0]?.request.idempotencyKey, `missed-call-${callId}`);
    assert.equal((await get(second, callId)).textStatus, 'queued');
  });

  test('a sending text that is still fresh is left alone', async () => {
    const first = await createHarness();
    const callId = first.newCallId();
    await fresh(first.store, callId, new Date().toISOString());
    await first.store.claimText({ callId, caller: CALLER, now: new Date(), windowMs: 12 * 3_600_000, day: '2026-12-02', dailyCap: 200 });
    await first.store.startSending(callId, new Date(Date.now() - 60_000).toISOString());
    const second = await createHarness({}, { store: first.store });
    await second.app.texts.recover();
    await second.settle();
    assert.equal(second.sent.sends.length, 0);
  });

  test('a missed call whose text was never considered is picked up', async () => {
    const first = await createHarness();
    const callId = first.newCallId();
    await fresh(first.store, callId, minutes(-5).toISOString());
    const second = await createHarness({}, { store: first.store });
    await second.app.texts.recover();
    await second.settle();
    assert.equal(second.sent.sends.length, 1);
    assert.equal(second.sent.sends[0]?.request.to, CALLER);
    assert.equal((await get(second, callId)).textStatus, 'queued');
  });

  test('a missed call from the last few seconds is left for the live handler', async () => {
    const first = await createHarness();
    const callId = first.newCallId();
    await fresh(first.store, callId, new Date().toISOString());
    await first.app.texts.recover();
    await first.settle();
    assert.equal(first.sent.sends.length, 0);
    assert.equal((await get(first, callId)).textStatus, 'none');
  });

  test('a missed call older than six hours is not texted late', async () => {
    const first = await createHarness();
    const callId = first.newCallId();
    await fresh(first.store, callId, hours(-7, new Date()).toISOString());
    await first.app.texts.recover();
    await first.settle();
    assert.equal(first.sent.sends.length, 0);
  });

  test('a call that is still ringing is not picked up as missed', async () => {
    const first = await createHarness();
    const callId = first.newCallId();
    await fresh(first.store, callId, minutes(-5).toISOString(), 'ringing');
    await first.app.texts.recover();
    await first.settle();
    assert.equal(first.sent.sends.length, 0);
  });

  test('the background tick performs the same recovery', async () => {
    const first = await createHarness();
    const callId = first.newCallId();
    await fresh(first.store, callId, minutes(-5).toISOString());
    await first.app.tick();
    await first.settle();
    assert.equal(first.sent.sends.length, 1);
    assert.equal((await get(first, callId)).textStatus, 'queued');
  });
});

describe('calling a text off', () => {
  const quiet = { QUIET_HOURS: '21:00-08:00' };

  test('STOP while a text is scheduled cancels it with Sent', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-03T03:00:00Z');
    const callId = await miss(h);
    const res = await h.inbound('STOP');
    assert.equal(res.status, 200);
    assert.deepEqual(h.sent.cancels, ['msg-1']);
    assert.equal((await get(h, callId)).textStatus, 'cancelled');
  });

  test('STOP while a text is scheduled stores the opt out and releases the window', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-03T03:00:00Z');
    await miss(h);
    await h.inbound('STOP');
    assert.equal(await h.store.isOptedOut(CALLER), true);
    await h.inbound('START');
    const next = await miss(h);
    assert.equal((await get(h, next)).textStatus, 'scheduled');
  });

  test('STOP after a text already went out cancels nothing', async () => {
    const h = await createHarness();
    const callId = await miss(h);
    await h.inbound('STOP');
    assert.deepEqual(h.sent.cancels, []);
    assert.equal((await get(h, callId)).textStatus, 'queued');
  });

  test('an opt out while a text is still pending marks it cancelled without calling Sent', async () => {
    const h = await createHarness();
    h.sent.sendFailure = new Error('socket hang up');
    const callId = await miss(h);
    h.sent.sendFailure = undefined;
    await h.app.replies.handleContact('contact.opt_out', { from: CALLER });
    const call = await get(h, callId);
    assert.equal(call.textStatus, 'cancelled');
    assert.deepEqual(h.sent.cancels, []);
    h.at(minutes(2));
    await h.app.texts.recover();
    assert.equal(h.sent.sends.length, 0);
  });

  test('a failing cancel answers 500 and the opt out is already stored', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-03T03:00:00Z');
    await miss(h);
    h.sent.cancelFailure = sentError(503, 'Sent is down');
    const res = await h.inbound('STOP');
    assert.equal(res.status, 500);
    assert.equal(await h.store.isOptedOut(CALLER), true);
  });

  test('a failing cancel leaves the text scheduled until the event is redelivered', async () => {
    const h = await createHarness(quiet);
    h.at('2026-12-03T03:00:00Z');
    const callId = await miss(h);
    h.sent.cancelFailure = sentError(503, 'Sent is down');
    await h.inbound('STOP', CALLER, { message_id: 'inbound-stop' }, { id: 'evt-stop' });
    assert.equal((await get(h, callId)).textStatus, 'scheduled');
    h.sent.cancelFailure = undefined;
    const again = await h.inbound('STOP', CALLER, { message_id: 'inbound-stop' }, { id: 'evt-stop' });
    assert.equal(again.status, 200);
    assert.equal((await get(h, callId)).textStatus, 'cancelled');
    assert.deepEqual(h.sent.cancels, ['msg-1']);
  });
});
