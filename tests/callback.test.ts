import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { CALLBACK_KEY, CALLER, createHarness, FRONT_DESK, type Harness, quietConsole, sign, VOICE_NUMBER, wait } from './helpers';

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

const OFFICE = { BUSINESS_HOURS: 'mon-fri 09:00-17:00; sat 09:00-13:00' };
const hangup = { action: { action: 'hangup' } };

const decisionAt = async (env: Record<string, string>, iso: string): Promise<string | undefined> => {
  const h = await createHarness(env);
  h.at(iso);
  const callId = h.newCallId();
  const res = await h.question({ callId });
  assert.equal(res.status, 200);
  return (await h.store.getCall(callId))?.decision;
};

async function rawQuestion(h: Harness, raw: string, headers: Record<string, string> = {}) {
  const id = 'evt-raw';
  const timestamp = Math.floor(Date.now() / 1000);
  return h.call('POST', '/voice/callback', raw, {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': sign(CALLBACK_KEY, id, timestamp, raw),
    ...headers,
  });
}

describe('callback request parsing', () => {
  test('signed invalid JSON is 400', async () => {
    const h = await createHarness();
    const res = await h.question({}, { raw: '{"type":' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /not valid JSON/);
  });

  test('an empty signed body is 400', async () => {
    const h = await createHarness();
    assert.equal((await h.question({}, { raw: '' })).status, 400);
  });

  test('a signed array body is 400', async () => {
    const h = await createHarness();
    assert.equal((await h.question({}, { raw: '[{"type":"call.request"}]' })).status, 400);
  });

  test('a signed string body is 400', async () => {
    const h = await createHarness();
    assert.equal((await h.question({}, { raw: '"call.request"' })).status, 400);
  });

  test('a missing type is 400', async () => {
    const h = await createHarness();
    const res = await h.question({ type: undefined });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /type/);
  });

  for (const version of ['2', '0', 1]) {
    test(`version ${JSON.stringify(version)} is 400`, async () => {
      const h = await createHarness();
      const res = await h.question({ version });
      assert.equal(res.status, 400);
      assert.match(res.body.error, /version/);
    });
  }

  for (const callId of ['', 'abc', 'call_short', 'call_has space1', 'call_../etc/pass', `call_${'a'.repeat(65)}`]) {
    test(`callId ${JSON.stringify(callId).slice(0, 22)} is 400`, async () => {
      const h = await createHarness();
      const res = await h.question({ callId });
      assert.equal(res.status, 400);
      assert.match(res.body.error, /callId/);
    });
  }

  test('a missing callId is 400', async () => {
    const h = await createHarness();
    assert.equal((await h.question({ callId: undefined })).status, 400);
  });

  test('a missing number is 400', async () => {
    const h = await createHarness();
    assert.equal((await h.question({ number: undefined })).status, 400);
  });

  test('a number that is not a phone number is 400', async () => {
    const h = await createHarness();
    assert.equal((await h.question({ number: 'call me' })).status, 400);
  });

  test('a number given as a JSON number is 400', async () => {
    const h = await createHarness();
    assert.equal((await h.question({ number: 14155550100 })).status, 400);
  });

  const spellings: [string, string][] = [
    ['with spaces', '+1 415 555 0100'],
    ['with parentheses', '+1 (415) 555-0100'],
    ['with dots', '+1.415.555.0100'],
    ['without a plus', '14155550100'],
    ['with a 00 prefix', '0014155550100'],
    ['as a ten digit US number', '4155550100'],
  ];
  for (const [name, number] of spellings) {
    test(`a number ${name} is accepted as the business number`, async () => {
      const h = await createHarness();
      const callId = h.newCallId();
      const res = await h.question({ number, callId });
      assert.equal(res.status, 200);
      assert.equal((await h.store.getCall(callId))?.number, VOICE_NUMBER);
    });
  }

  test('a number that is not the VOICE_NUMBER is 404', async () => {
    const h = await createHarness();
    const res = await h.question({ number: '+14155550177' });
    assert.equal(res.status, 404);
  });

  test('a question for another number stores nothing', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    await h.question({ number: '+14155550177', callId });
    assert.equal(await h.store.getCall(callId), undefined);
  });

  test('unknown fields are ignored', async () => {
    const h = await createHarness();
    const res = await h.question({ region: 'us-east', extra: { nested: [1, 2, 3] }, future: true });
    assert.equal(res.status, 200);
    assert.equal(res.body.action.action, 'connectToNumber');
  });

  test('a body of exactly 32000 bytes is accepted', async () => {
    const h = await createHarness();
    const base = JSON.stringify({ type: 'call.request', version: '1', callId: h.newCallId(), number: VOICE_NUMBER, direction: 'inbound', from: { kind: 'number', number: CALLER }, to: { kind: 'number', number: VOICE_NUMBER }, pad: '' });
    const raw = base.replace('"pad":""', `"pad":"${'x'.repeat(32000 - Buffer.byteLength(base))}"`);
    assert.equal(Buffer.byteLength(raw), 32000);
    assert.equal((await rawQuestion(h, raw)).status, 200);
  });

  test('a body over 32000 bytes is 413 when no content-length is declared', async () => {
    const h = await createHarness();
    const raw = JSON.stringify({ type: 'call.request', pad: 'x'.repeat(32001) });
    const res = await rawQuestion(h, raw);
    assert.equal(res.status, 413);
  });

  test('a body over 32000 bytes is 413 when the content-length declares it', async () => {
    const h = await createHarness();
    const raw = JSON.stringify({ type: 'call.request', pad: 'x'.repeat(40000) });
    const res = await rawQuestion(h, raw, { 'content-length': String(Buffer.byteLength(raw)) });
    assert.equal(res.status, 413);
  });

  test('a content-length that lies low does not let an oversized body through', async () => {
    const h = await createHarness();
    const raw = JSON.stringify({ type: 'call.request', pad: 'x'.repeat(40000) });
    const res = await rawQuestion(h, raw, { 'content-length': '100' });
    assert.equal(res.status, 413);
  });

  test('the size limit counts bytes, not characters', async () => {
    const h = await createHarness();
    const raw = JSON.stringify({ type: 'call.request', pad: '\u00e9'.repeat(16001) });
    assert.ok(raw.length < 32000);
    assert.equal((await rawQuestion(h, raw)).status, 413);
  });

  test('an oversized body is rejected before its signature is checked', async () => {
    const h = await createHarness();
    const raw = JSON.stringify({ pad: 'x'.repeat(40000) });
    const res = await rawQuestion(h, raw, { 'webhook-signature': 'v1,AAAA' });
    assert.equal(res.status, 413);
  });
});

describe('callback answers', () => {
  test('the ring answer has exactly the documented shape', async () => {
    const h = await createHarness(OFFICE);
    h.at('2026-06-01T16:00:00Z');
    const res = await h.question();
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { action: { action: 'connectToNumber', number: FRONT_DESK, callerId: VOICE_NUMBER, dialTimeoutSeconds: 20, record: false } });
  });

  test('the response is JSON and not cached', async () => {
    const h = await createHarness();
    const res = await h.question();
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  test('dialTimeoutSeconds follows a custom RING_SECONDS', async () => {
    const h = await createHarness({ RING_SECONDS: '32' });
    const res = await h.question();
    assert.equal(res.body.action.dialTimeoutSeconds, 32);
  });

  test('a ringing call is stored as ringing with the caller', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    await h.question({ callId });
    const call = await h.store.getCall(callId);
    assert.equal(call?.state, 'ringing');
    assert.equal(call?.decision, 'ring');
    assert.equal(call?.caller, CALLER);
    assert.equal(call?.direction, 'inbound');
    assert.equal(call?.attempts, 1);
  });

  test('a ringing call sends no text by itself', async () => {
    const h = await createHarness();
    await h.question();
    await h.settle();
    assert.equal(h.sent.sends.length, 0);
  });

  test('no FORWARD_TO says the unavailable message and hangs up', async () => {
    const h = await createHarness({ FORWARD_TO: '' });
    const callId = h.newCallId();
    const res = await h.question({ callId });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { instructions: [{ instruction: 'say', text: h.config.unavailableMessage, locale: 'en-US' }], action: { action: 'hangup' } });
    const call = await h.store.getCall(callId);
    assert.equal(call?.decision, 'no_phones');
    assert.equal(call?.state, 'missed');
    assert.equal(call?.missReason, 'no_phones');
  });

  test('no FORWARD_TO sends one text right away', async () => {
    const h = await createHarness({ FORWARD_TO: '' });
    await h.question();
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
    assert.equal(h.sent.sends[0]?.request.to, CALLER);
  });

  test('after hours says the message with the configured locale and hangs up', async () => {
    const h = await createHarness({ ...OFFICE, VOICE_LOCALE: 'en-GB', AFTER_HOURS_MESSAGE: 'We are closed. We will text you.' });
    h.at('2026-06-02T02:00:00Z');
    const callId = h.newCallId();
    const res = await h.question({ callId });
    assert.deepEqual(res.body, { instructions: [{ instruction: 'say', text: 'We are closed. We will text you.', locale: 'en-GB' }], action: { action: 'hangup' } });
    const call = await h.store.getCall(callId);
    assert.equal(call?.decision, 'after_hours');
    assert.equal(call?.state, 'missed');
    assert.equal(call?.missReason, 'after_hours');
  });

  test('after hours sends one text', async () => {
    const h = await createHarness(OFFICE);
    h.at('2026-06-02T02:00:00Z');
    await h.question();
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
  });

  test('after hours with no FORWARD_TO uses the after hours message', async () => {
    const h = await createHarness({ ...OFFICE, FORWARD_TO: '' });
    h.at('2026-06-02T02:00:00Z');
    const res = await h.question();
    assert.equal(res.body.instructions[0].text, h.config.afterHoursMessage);
  });

  test('empty hours mean the phone rings at any time of day', async () => {
    const h = await createHarness();
    h.at('2026-06-07T07:00:00Z');
    const res = await h.question();
    assert.equal(res.body.action.action, 'connectToNumber');
  });

  describe('business hours edges in America/New_York', () => {
    const cases: [string, string, string][] = [
      ['one minute before opening', '2026-06-01T12:59:00Z', 'after_hours'],
      ['the first minute of the day', '2026-06-01T13:00:00Z', 'ring'],
      ['the last minute of the day', '2026-06-01T20:59:00Z', 'ring'],
      ['the minute the office closes', '2026-06-01T21:00:00Z', 'after_hours'],
      ['a sunday', '2026-06-07T16:00:00Z', 'after_hours'],
      ['the saturday window start', '2026-06-06T13:00:00Z', 'ring'],
      ['the last minute of the saturday window', '2026-06-06T16:59:00Z', 'ring'],
      ['the saturday window end', '2026-06-06T17:00:00Z', 'after_hours'],
      ['saturday evening', '2026-06-07T00:30:00Z', 'after_hours'],
    ];
    for (const [name, iso, decision] of cases) {
      test(`${name} is ${decision}`, async () => assert.equal(await decisionAt(OFFICE, iso), decision));
    }

    test('a closed weekday is after_hours at noon', async () => {
      assert.equal(await decisionAt({ BUSINESS_HOURS: 'mon,tue,thu,fri 09:00-17:00' }, '2026-06-03T16:00:00Z'), 'after_hours');
    });

    test('a closed date is after_hours at noon', async () => {
      assert.equal(await decisionAt({ ...OFFICE, CLOSED_DATES: '2026-06-03' }, '2026-06-03T16:00:00Z'), 'after_hours');
    });

    test('the day after a closed date rings', async () => {
      assert.equal(await decisionAt({ ...OFFICE, CLOSED_DATES: '2026-06-03' }, '2026-06-04T16:00:00Z'), 'ring');
    });

    test('an overnight window rings after midnight and closes at its end', async () => {
      const env = { BUSINESS_HOURS: 'fri 18:00-02:00' };
      assert.equal(await decisionAt(env, '2026-06-06T05:00:00Z'), 'ring');
      assert.equal(await decisionAt(env, '2026-06-06T06:00:00Z'), 'after_hours');
    });

    test('a closed date is read in the business timezone', async () => {
      const env = { BUSINESS_HOURS: 'mon-sun 00:00-24:00', CLOSED_DATES: '2026-06-03' };
      assert.equal(await decisionAt(env, '2026-06-04T02:00:00Z'), 'after_hours');
      assert.equal(await decisionAt(env, '2026-06-04T04:00:00Z'), 'ring');
    });
  });

  describe('daylight saving changes', () => {
    const cases: [string, string, string, string][] = [
      ['New York after spring forward, one minute early', 'America/New_York', '2026-03-09T12:59:00Z', 'after_hours'],
      ['New York after spring forward, opening', 'America/New_York', '2026-03-09T13:00:00Z', 'ring'],
      ['New York before spring forward, 13:00 UTC is still early', 'America/New_York', '2026-03-06T13:00:00Z', 'after_hours'],
      ['New York before spring forward, opening', 'America/New_York', '2026-03-06T14:00:00Z', 'ring'],
      ['New York after fall back, 13:59 UTC is early', 'America/New_York', '2026-11-02T13:59:00Z', 'after_hours'],
      ['New York after fall back, opening', 'America/New_York', '2026-11-02T14:00:00Z', 'ring'],
      ['New York after fall back, closing', 'America/New_York', '2026-11-02T22:00:00Z', 'after_hours'],
      ['London before the March change', 'Europe/London', '2026-03-27T09:00:00Z', 'ring'],
      ['London after the March change, one minute early', 'Europe/London', '2026-03-30T07:59:00Z', 'after_hours'],
      ['London after the March change, opening', 'Europe/London', '2026-03-30T08:00:00Z', 'ring'],
      ['London after the October change, 08:00 UTC is early', 'Europe/London', '2026-10-26T08:00:00Z', 'after_hours'],
      ['London after the October change, opening', 'Europe/London', '2026-10-26T09:00:00Z', 'ring'],
      ['Adelaide one minute early', 'Australia/Adelaide', '2026-05-31T23:29:00Z', 'after_hours'],
      ['Adelaide opening at the half hour', 'Australia/Adelaide', '2026-05-31T23:30:00Z', 'ring'],
      ['Adelaide closing at the half hour', 'Australia/Adelaide', '2026-06-01T07:30:00Z', 'after_hours'],
      ['Adelaide last minute of the day', 'Australia/Adelaide', '2026-06-01T07:29:00Z', 'ring'],
    ];
    for (const [name, BUSINESS_TIMEZONE, iso, decision] of cases) {
      test(`${name} is ${decision}`, async () => assert.equal(await decisionAt({ ...OFFICE, BUSINESS_TIMEZONE }, iso), decision));
    }
  });

  test('the business timezone, not the server timezone, decides', async () => {
    const instant = '2026-06-01T23:30:00Z';
    assert.equal(await decisionAt({ ...OFFICE, BUSINESS_TIMEZONE: 'America/New_York' }, instant), 'after_hours');
    assert.equal(await decisionAt({ ...OFFICE, BUSINESS_TIMEZONE: 'Australia/Sydney' }, instant), 'ring');
  });
});

describe('outbound and other question types', () => {
  const outbound = (to: unknown, from: unknown = { kind: 'user', identity: 'emily-carter' }) => ({ direction: 'outbound', from, to });

  test('an outbound call to a number is connected with the business number as callerId', async () => {
    const h = await createHarness();
    const res = await h.question(outbound({ kind: 'number', number: '+14155550177' }));
    assert.deepEqual(res.body, { action: { action: 'connectToNumber', number: '+14155550177', callerId: VOICE_NUMBER, record: false } });
  });

  test('an outbound call from a user to a user is connected', async () => {
    const h = await createHarness();
    const res = await h.question(outbound({ kind: 'user', identity: 'front-desk' }));
    assert.deepEqual(res.body, { action: { action: 'connectToUser', identity: 'front-desk', record: false } });
  });

  test('an outbound call to a conference is connected', async () => {
    const h = await createHarness();
    const res = await h.question(outbound({ kind: 'conference', name: 'morning-huddle' }));
    assert.deepEqual(res.body, { action: { action: 'connectToConference', name: 'morning-huddle', record: false } });
  });

  test('a conference name that is too long falls back to a hangup', async () => {
    const h = await createHarness();
    const res = await h.question(outbound({ kind: 'conference', name: 'c'.repeat(28) }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, hangup);
  });

  test('an identity with bad characters falls back to a hangup', async () => {
    const h = await createHarness();
    const res = await h.question(outbound({ kind: 'user', identity: 'emily carter; rm' }));
    assert.deepEqual(res.body, hangup);
  });

  test('an outbound call is passed through even after hours', async () => {
    const h = await createHarness(OFFICE);
    h.at('2026-06-02T02:00:00Z');
    const res = await h.question(outbound({ kind: 'user', identity: 'front-desk' }));
    assert.equal(res.body.action.action, 'connectToUser');
  });

  test('an outbound call is stored as ignored and never creates a text', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    await h.question({ callId, ...outbound({ kind: 'number', number: '+14155550177' }) });
    await h.settle();
    const call = await h.store.getCall(callId);
    assert.equal(call?.decision, 'passthrough');
    assert.equal(call?.state, 'ignored');
    assert.equal(call?.direction, 'outbound');
    assert.equal(call?.textStatus, 'none');
    assert.equal(h.sent.sends.length, 0);
  });

  test('a failed event for an outbound call sends no text', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    await h.question({ callId, ...outbound({ kind: 'number', number: '+14155550177' }) });
    await h.callEvent('call.failed', callId, { reason: 'no_answer' });
    await h.settle();
    assert.equal(h.sent.sends.length, 0);
    assert.equal((await h.store.getCall(callId))?.state, 'ignored');
  });

  test('an unknown direction is passed through and stored as outbound', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    const res = await h.question({ callId, direction: 'sideways' });
    assert.equal(res.status, 200);
    assert.equal((await h.store.getCall(callId))?.decision, 'passthrough');
  });

  test('an unknown question type answers a hangup', async () => {
    const h = await createHarness();
    const res = await h.question({ type: 'call.input', digits: '1' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, hangup);
  });

  test('call.input stores nothing', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    await h.question({ type: 'call.input', callId, digits: '1' });
    assert.equal(await h.store.getCall(callId), undefined);
    assert.equal((await h.store.listCalls(10)).length, 0);
  });

  test('a call.input after a call.request does not change the stored call', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    await h.question({ callId });
    await h.question({ type: 'call.input', callId, digits: '1' });
    const call = await h.store.getCall(callId);
    assert.equal(call?.attempts, 1);
    assert.equal(call?.decision, 'ring');
  });

  test('a brand new question type answers a hangup', async () => {
    const h = await createHarness();
    const res = await h.question({ type: 'call.surprise' });
    assert.deepEqual(res.body, hangup);
  });

  test('a test question answers like a live one', async () => {
    const h = await createHarness();
    const live = await h.question({ callId: h.newCallId() });
    const test_ = await h.question({ test: true });
    assert.deepEqual(test_.body, live.body);
  });

  test('a test question stores nothing and sends no text', async () => {
    const h = await createHarness({ FORWARD_TO: '' });
    const callId = h.newCallId();
    const res = await h.question({ test: true, callId });
    assert.equal(res.status, 200);
    await h.settle();
    assert.equal(await h.store.getCall(callId), undefined);
    assert.equal(h.sent.sends.length, 0);
  });

  test('a test question after hours answers with the message but stores nothing', async () => {
    const h = await createHarness(OFFICE);
    h.at('2026-06-02T02:00:00Z');
    const callId = h.newCallId();
    const res = await h.question({ test: true, callId });
    assert.equal(res.body.instructions[0].instruction, 'say');
    assert.equal(await h.store.getCall(callId), undefined);
  });

  test('an anonymous inbound caller rings and is stored without a number', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    const res = await h.question({ callId, from: { kind: 'anonymous' } });
    assert.equal(res.body.action.action, 'connectToNumber');
    const call = await h.store.getCall(callId);
    assert.equal(call?.caller, null);
    assert.equal(call?.callerKind, 'anonymous');
  });

  test('a missing from still rings and is stored without a number', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    const res = await h.question({ callId, from: undefined });
    assert.equal(res.body.action.action, 'connectToNumber');
    assert.equal((await h.store.getCall(callId))?.caller, null);
  });

  test('an unknown address kind rings and is stored as unknown', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    const res = await h.question({ callId, from: { kind: 'sip', uri: 'sip:emily@example.com' } });
    assert.equal(res.status, 200);
    const call = await h.store.getCall(callId);
    assert.equal(call?.callerKind, 'unknown');
    assert.equal(call?.caller, null);
  });

  test('an anonymous caller after hours is missed and gets no text', async () => {
    const h = await createHarness(OFFICE);
    h.at('2026-06-02T02:00:00Z');
    const callId = h.newCallId();
    await h.question({ callId, from: { kind: 'anonymous' } });
    await h.settle();
    assert.equal(h.sent.sends.length, 0);
    assert.equal((await h.store.getCall(callId))?.state, 'missed');
  });

  test('a caller number written with punctuation is stored as E.164', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    await h.question({ callId, from: { kind: 'number', number: '(415) 555-0142' } });
    assert.equal((await h.store.getCall(callId))?.caller, CALLER);
  });
});

describe('callback idempotency', () => {
  test('the same callId twice stores one row and counts two attempts', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    await h.question({ callId });
    await h.question({ callId });
    const calls = await h.store.listCalls(10);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.attempts, 2);
  });

  test('a retried callback returns the identical answer', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    const first = await h.question({ callId });
    const retry = await h.question({ callId }, { retry: true });
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.body, first.body);
  });

  test('a retry with x-sent-retry is counted as an attempt, not as a new call', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    await h.question({ callId });
    await h.question({ callId }, { retry: true });
    await h.question({ callId }, { retry: true });
    assert.equal((await h.store.getCall(callId))?.attempts, 3);
    assert.equal((await h.store.listCalls(10)).length, 1);
  });

  test('a retry returns the stored answer even when the hours changed in between', async () => {
    const h = await createHarness(OFFICE);
    const callId = h.newCallId();
    h.at('2026-06-01T16:00:00Z');
    const first = await h.question({ callId });
    assert.equal(first.body.action.action, 'connectToNumber');
    h.at('2026-06-02T02:00:00Z');
    const retry = await h.question({ callId }, { retry: true });
    assert.deepEqual(retry.body, first.body);
    const call = await h.store.getCall(callId);
    assert.equal(call?.decision, 'ring');
    assert.equal(call?.state, 'ringing');
  });

  test('a retry after hours then open returns the stored hangup', async () => {
    const h = await createHarness(OFFICE);
    const callId = h.newCallId();
    h.at('2026-06-02T02:00:00Z');
    const first = await h.question({ callId });
    h.at('2026-06-02T16:00:00Z');
    const retry = await h.question({ callId });
    assert.deepEqual(retry.body, first.body);
    assert.equal(retry.body.action.action, 'hangup');
  });

  test('a retried after hours call sends only one text', async () => {
    const h = await createHarness(OFFICE);
    h.at('2026-06-02T02:00:00Z');
    const callId = h.newCallId();
    await h.question({ callId });
    await h.question({ callId }, { retry: true });
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
  });

  test('a retried after hours call raises one alert', async () => {
    const h = await createHarness({ ...OFFICE, ALERT_WEBHOOK_URL: 'https://hooks.example.com/alerts' });
    h.at('2026-06-02T02:00:00Z');
    const callId = h.newCallId();
    await h.question({ callId });
    await h.question({ callId }, { retry: true });
    await h.settle();
    assert.equal(h.alertRequests.length, 1);
  });

  test('8 parallel identical callbacks give one row and one answer', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    const replies = await Promise.all(Array.from({ length: 8 }, () => h.question({ callId })));
    assert.ok(replies.every((r) => r.status === 200));
    assert.equal(new Set(replies.map((r) => JSON.stringify(r.body))).size, 1);
    const calls = await h.store.listCalls(10);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.attempts, 8);
  });

  test('8 parallel identical after hours callbacks send one text', async () => {
    const h = await createHarness(OFFICE);
    h.at('2026-06-02T02:00:00Z');
    const callId = h.newCallId();
    await Promise.all(Array.from({ length: 8 }, () => h.question({ callId })));
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
  });

  test('different callIds from the same caller store different rows', async () => {
    const h = await createHarness();
    await h.question();
    await h.question();
    assert.equal((await h.store.listCalls(10)).length, 2);
  });

  test('a callback arriving after call.failed was processed keeps the missed state', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    h.sent.remoteCalls.set(callId, { id: callId, direction: 'inbound', status: 'NO_ANSWER', failureReason: null, fromKind: 'number', fromValue: CALLER, toKind: 'number', toValue: VOICE_NUMBER, number: VOICE_NUMBER, durationSeconds: null, connectedNumber: null, answeredAt: null, endedAt: null, startedAt: new Date().toISOString() });
    assert.equal((await h.callEvent('call.failed', callId, { reason: 'no_answer' })).status, 200);
    assert.equal((await h.store.getCall(callId))?.state, 'missed');
    const res = await h.question({ callId });
    assert.equal(res.status, 200);
    const call = await h.store.getCall(callId);
    assert.equal(call?.state, 'missed');
    assert.equal(call?.missReason, 'no_answer');
  });

  test('a callback arriving after call.failed still gets an answer', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    h.sent.remoteCalls.set(callId, { id: callId, direction: 'inbound', status: 'NO_ANSWER', failureReason: null, fromKind: 'number', fromValue: CALLER, toKind: 'number', toValue: VOICE_NUMBER, number: VOICE_NUMBER, durationSeconds: null, connectedNumber: null, answeredAt: null, endedAt: null, startedAt: new Date().toISOString() });
    await h.callEvent('call.failed', callId, { reason: 'no_answer' });
    const res = await h.question({ callId });
    assert.equal(res.body.action.action, 'connectToNumber');
  });

  test('a callback arriving after call.failed does not send a second text', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    h.sent.remoteCalls.set(callId, { id: callId, direction: 'inbound', status: 'NO_ANSWER', failureReason: null, fromKind: 'number', fromValue: CALLER, toKind: 'number', toValue: VOICE_NUMBER, number: VOICE_NUMBER, durationSeconds: null, connectedNumber: null, answeredAt: null, endedAt: null, startedAt: new Date().toISOString() });
    await h.callEvent('call.failed', callId, { reason: 'no_answer' });
    await h.question({ callId });
    await h.question({ callId }, { retry: true });
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
  });

  test('a callback arriving after call.completed keeps the ended state', async () => {
    const h = await createHarness();
    const callId = h.newCallId();
    h.sent.remoteCalls.set(callId, { id: callId, direction: 'inbound', status: 'COMPLETED', failureReason: null, fromKind: 'number', fromValue: CALLER, toKind: 'number', toValue: VOICE_NUMBER, number: VOICE_NUMBER, durationSeconds: 42, connectedNumber: FRONT_DESK, answeredAt: null, endedAt: null, startedAt: new Date().toISOString() });
    await h.callEvent('call.completed', callId, { duration_seconds: 42 });
    assert.equal((await h.store.getCall(callId))?.state, 'ended');
    await h.question({ callId });
    const call = await h.store.getCall(callId);
    assert.equal(call?.state, 'ended');
    assert.equal(call?.durationSeconds, 42);
    await h.settle();
    assert.equal(h.sent.sends.length, 0);
  });

  test('a late after hours callback does not turn an ended call into a missed one', async () => {
    const h = await createHarness(OFFICE);
    const callId = h.newCallId();
    h.sent.remoteCalls.set(callId, { id: callId, direction: 'inbound', status: 'COMPLETED', failureReason: null, fromKind: 'number', fromValue: CALLER, toKind: 'number', toValue: VOICE_NUMBER, number: VOICE_NUMBER, durationSeconds: 30, connectedNumber: FRONT_DESK, answeredAt: null, endedAt: null, startedAt: new Date().toISOString() });
    await h.callEvent('call.completed', callId, { duration_seconds: 30 });
    h.at('2026-06-02T02:00:00Z');
    await h.question({ callId });
    await h.settle();
    assert.equal((await h.store.getCall(callId))?.state, 'ended');
    assert.equal((await h.store.getCall(callId))?.missReason, null);
    assert.equal(h.sent.sends.length, 0);
  });
});

describe('callback speed and failure handling', () => {
  test('the answer returns while a text send is still blocked', async () => {
    const h = await createHarness(OFFICE);
    h.at('2026-06-02T02:00:00Z');
    const release = h.sent.holdSends();
    let released = false;
    const res = await Promise.race([h.question(), wait(2000).then(() => undefined)]);
    assert.ok(res, 'the callback did not answer while the send was blocked');
    assert.equal(released, false);
    assert.equal(res.status, 200);
    assert.equal(res.body.action.action, 'hangup');
    assert.equal(h.sent.sends.length, 0);
    released = true;
    release();
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
  });

  test('the answer is fast when the send is blocked', async () => {
    const h = await createHarness(OFFICE);
    h.at('2026-06-02T02:00:00Z');
    const release = h.sent.holdSends();
    const started = Date.now();
    await h.question();
    const elapsed = Date.now() - started;
    release();
    await h.settle();
    assert.ok(elapsed < 1500, `the answer took ${elapsed} ms`);
  });

  test('the blocked send runs exactly once after release', async () => {
    const h = await createHarness({ FORWARD_TO: '' });
    const release = h.sent.holdSends();
    await h.question();
    await wait(20);
    assert.equal(h.sent.sends.length, 0);
    release();
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
    assert.equal(h.sent.sends[0]?.request.to, CALLER);
  });

  test('a store failure while saving still answers', async () => {
    const h = await createHarness();
    h.store.saveDecision = async () => {
      throw new Error('database is locked');
    };
    const res = await h.question();
    assert.equal(res.status, 200);
    assert.equal(res.body.action.action, 'connectToNumber');
  });

  test('a store failure while saving logs the call id and the cause', async () => {
    const h = await createHarness();
    const lines: string[] = [];
    console.error = (...args: unknown[]) => void lines.push(args.join(' '));
    h.store.saveDecision = async () => {
      throw new Error('database is locked');
    };
    const callId = h.newCallId();
    await h.question({ callId });
    assert.ok(lines.some((line) => line.includes(callId) && line.includes('database is locked')), lines.join('\n'));
  });

  test('a store failure on an after hours call still says the message', async () => {
    const h = await createHarness(OFFICE);
    h.at('2026-06-02T02:00:00Z');
    h.store.saveDecision = async () => {
      throw new Error('disk full');
    };
    const res = await h.question();
    assert.equal(res.status, 200);
    assert.equal(res.body.action.action, 'hangup');
    assert.equal(res.body.instructions[0].instruction, 'say');
  });

  test('a store failure sends no text for a call that was not saved', async () => {
    const h = await createHarness(OFFICE);
    h.at('2026-06-02T02:00:00Z');
    h.store.saveDecision = async () => {
      throw new Error('disk full');
    };
    await h.question();
    await h.settle();
    assert.equal(h.sent.sends.length, 0);
  });
});

describe('a slow database does not make the answer late (#8)', () => {
  const ALERTS = { ...OFFICE, ALERT_WEBHOOK_URL: 'https://hooks.maplestreetdental.test/alerts' };

  // Holds every saveDecision until the returned function is called, like a cold database.
  function holdSaves(h: Harness, outcome: 'save' | 'fail' = 'save'): () => void {
    const original = h.store.saveDecision.bind(h.store);
    const gate = Promise.withResolvers<void>();
    h.store.saveDecision = async (decision) => {
      await gate.promise;
      if (outcome === 'fail') throw new Error('connection terminated');
      return original(decision);
    };
    return () => gate.resolve();
  }

  test('with the save held for 3 seconds, the answer comes in under 2 seconds and the call is saved once', async () => {
    const h = await createHarness();
    const release = holdSaves(h);
    const callId = h.newCallId();
    const started = performance.now();
    const res = await h.question({ callId });
    const elapsed = performance.now() - started;
    assert.equal(res.status, 200);
    assert.equal(res.body.action.action, 'connectToNumber');
    assert.ok(elapsed < 2_000, `answered after ${Math.round(elapsed)} ms`);
    assert.equal(await h.store.getCall(callId), undefined, 'the save is still held');

    await wait(3_000 - elapsed);
    release();
    await h.settle();
    const call = await h.store.getCall(callId);
    assert.equal(call?.state, 'ringing');
    assert.equal((await h.store.listCalls(50)).filter((row) => row.id === callId).length, 1);
  });

  test('an after hours miss sends its alert and its text once, after the late save lands', async () => {
    const h = await createHarness(ALERTS, { saveDeadlineMs: 50 });
    h.at('2026-06-02T02:00:00Z');
    const release = holdSaves(h);
    const callId = h.newCallId();
    const res = await h.question({ callId });
    assert.equal(res.body.action.action, 'hangup');
    assert.equal(res.body.instructions[0].text, h.config.afterHoursMessage);

    await wait(100);
    assert.equal(h.sent.sends.length, 0, 'no text before the call is saved');
    assert.equal(h.alertRequests.length, 0, 'no alert before the call is saved');

    release();
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
    assert.equal(h.alertRequests.length, 1);
    assert.equal((await h.store.getCall(callId))?.missReason, 'after_hours');
  });

  test('a retry during the hold gets the same answer, and the miss is still handled once', async () => {
    const h = await createHarness(ALERTS, { saveDeadlineMs: 50 });
    h.at('2026-06-02T02:00:00Z');
    const release = holdSaves(h);
    const callId = h.newCallId();
    const first = await h.question({ callId });
    const retry = await h.question({ callId }, { retry: true });
    assert.deepEqual(retry.body, first.body);

    release();
    await h.settle();
    assert.equal((await h.store.listCalls(50)).filter((row) => row.id === callId).length, 1);
    assert.equal(h.sent.sends.length, 1);
    assert.equal(h.alertRequests.length, 1);
  });

  test('a late save that fails is logged and sends nothing', async () => {
    const h = await createHarness(OFFICE, { saveDeadlineMs: 50 });
    h.at('2026-06-02T02:00:00Z');
    const lines: string[] = [];
    console.error = (...args: unknown[]) => void lines.push(args.join(' '));
    const release = holdSaves(h, 'fail');
    const callId = h.newCallId();
    const res = await h.question({ callId });
    assert.equal(res.body.action.action, 'hangup');

    release();
    await h.settle();
    assert.ok(lines.some((line) => line.includes(callId) && line.includes('answered without it') && line.includes('connection terminated')), lines.join('\n'));
    assert.equal(await h.store.getCall(callId), undefined);
    assert.equal(h.sent.sends.length, 0);
  });

  test('a quick save still answers with the stored answer', async () => {
    const h = await createHarness(OFFICE, { saveDeadlineMs: 1_000 });
    h.at('2026-06-02T02:00:00Z');
    const callId = h.newCallId();
    await h.question({ callId });
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
    assert.equal((await h.store.getCall(callId))?.state, 'missed');
  });
});
