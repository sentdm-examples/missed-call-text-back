import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import { CALL_CSV_COLUMNS, REPLY_CSV_COLUMNS } from '../src/api';
import type { Check } from '../src/readiness';
import { CALLBACK_SECRET, CALLER, createHarness, FRONT_DESK, type Harness, OTHER_CALLER, quietConsole, sentError, VOICE_NUMBER, WEBHOOK_SECRET } from './helpers';

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

const FAILING_CALLER = '+14155550150';
const YESTERDAY_CALLER = '+14155550160';
const TODAY = '2026-12-02T15:00:00Z';
const PASSWORD = 'a long enough password';

interface Seeded {
  texted: string;
  answered: string;
  skipped: string;
  failed: string;
  yesterday: string;
  messageId: string;
  replyId: string;
}

/** One day at Maple Street Dental: a missed call that got a text, an answered call, a hidden caller, a text that failed, and a call from the day before. */
async function seed(h: Harness): Promise<Seeded> {
  h.sent.failFor.add(FAILING_CALLER);
  h.at('2026-12-01T15:00:00Z');
  const yesterday = h.newCallId();
  await h.question({ callId: yesterday, from: { kind: 'number', number: YESTERDAY_CALLER } });
  await h.callEvent('call.failed', yesterday, { reason: 'no_answer' });
  await h.settle();

  h.at(TODAY);
  const texted = h.newCallId();
  await h.question({ callId: texted });
  await h.callEvent('call.failed', texted, { reason: 'no_answer' });
  await h.settle();
  const messageId = (await h.store.getCall(texted))?.textMessageId as string;
  await h.messageEvent('message.delivered', messageId);

  const answered = h.newCallId();
  await h.question({ callId: answered, from: { kind: 'number', number: OTHER_CALLER } });
  await h.callEvent('call.answered', answered);
  await h.callEvent('call.completed', answered, { duration_seconds: 60 });

  const skipped = h.newCallId();
  await h.question({ callId: skipped, from: { kind: 'anonymous' } });
  await h.callEvent('call.failed', skipped, { reason: 'no_answer' });

  const failed = h.newCallId();
  await h.question({ callId: failed, from: { kind: 'number', number: FAILING_CALLER } });
  await h.callEvent('call.failed', failed, { reason: 'no_answer' });
  await h.settle();

  await h.inbound('Can I come in tomorrow morning?');
  await h.settle();
  const [reply] = await h.store.listReplies(5);
  return { texted, answered, skipped, failed, yesterday, messageId, replyId: reply?.id as string };
}

const FULL_NUMBERS = [CALLER, OTHER_CALLER, FAILING_CALLER, YESTERDAY_CALLER, VOICE_NUMBER, FRONT_DESK];
const assertNoFullNumber = (payload: unknown, label: string) => {
  const text = JSON.stringify(payload);
  for (const number of FULL_NUMBERS) assert.ok(!text.includes(number), `${label} contains ${number}`);
  assert.doesNotMatch(text, /\+\d{8,}/, `${label} contains a long phone number`);
};

const statuses = (checks: Check[]) => Object.fromEntries(checks.map((c) => [c.id, c.status]));

describe('summary', () => {
  let h: Harness;
  let ids: Seeded;
  beforeEach(async () => {
    h = await createHarness();
    ids = await seed(h);
  });

  test('the counts of the day add up', async () => {
    const res = await h.call('GET', '/api/admin/summary');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.today, { calls: 4, missed: 3, answered: 1, texted: 1, delivered: 1, failed: 1, skipped: 1 });
  });

  test('calls of other days are not counted in today', async () => {
    const res = await h.call('GET', '/api/admin/summary');
    assert.equal((await h.store.listCalls(20)).length, 5);
    assert.equal(res.body.today.calls, 4);
    assert.equal((await h.store.getCall(ids.yesterday))?.receivedAt.slice(0, 10), '2026-12-01');
  });

  test('failed texts are also counted across all days', async () => {
    assert.deepEqual((await h.call('GET', '/api/admin/summary')).body.allTime, { failed: 1 });
  });

  test('open replies, opt-outs and the daily text use are reported', async () => {
    const body = (await h.call('GET', '/api/admin/summary')).body;
    assert.equal(body.repliesOpen, 1);
    assert.equal(body.optOuts, 0);
    assert.deepEqual(body.dailyTexts, { used: 1, cap: 200 });
  });

  test('a handled reply is no longer counted as open', async () => {
    await h.call('POST', `/api/admin/replies/${ids.replyId}/handled`);
    assert.equal((await h.call('GET', '/api/admin/summary')).body.repliesOpen, 0);
  });

  test('a STOP is counted as an opt-out', async () => {
    await h.inbound('STOP');
    await h.settle();
    assert.equal((await h.call('GET', '/api/admin/summary')).body.optOuts, 1);
  });

  test('the alert block says that no alert address is set', async () => {
    assert.deepEqual((await h.call('GET', '/api/admin/summary')).body.alerts, { configured: false, pending: 0, failed: 0 });
  });

  test('the daily cap shows the configured value', async () => {
    const capped = await createHarness({ DAILY_TEXT_CAP: '7' });
    assert.deepEqual((await capped.call('GET', '/api/admin/summary')).body.dailyTexts, { used: 0, cap: 7 });
  });

  test('an empty database gives zero counts', async () => {
    const empty = await createHarness();
    const body = (await empty.call('GET', '/api/admin/summary')).body;
    assert.deepEqual(body.today, { calls: 0, missed: 0, answered: 0, texted: 0, delivered: 0, failed: 0, skipped: 0 });
    assert.equal(body.repliesOpen, 0);
  });

  test('outbound calls are not counted', async () => {
    await h.question({ direction: 'outbound', from: { kind: 'number', number: VOICE_NUMBER }, to: { kind: 'number', number: CALLER } });
    assert.equal((await h.call('GET', '/api/admin/summary')).body.today.calls, 4);
  });

  test('undelivered alerts are counted as pending when the endpoint is failing', async () => {
    const alerting = await createHarness({ ALERT_WEBHOOK_URL: 'https://hooks.maplestreetdental.test/alerts' });
    alerting.alertStatus.value = 500;
    const callId = alerting.newCallId();
    await alerting.question({ callId });
    await alerting.callEvent('call.failed', callId, { reason: 'no_answer' });
    await alerting.settle();
    const body = (await alerting.call('GET', '/api/admin/summary')).body;
    assert.deepEqual(body.alerts, { configured: true, pending: 1, failed: 0 });
  });
});

describe('summary beyond the list limit', () => {
  const NOW_AT = '2026-12-07T15:00:00Z';
  let h: Harness;
  let counter = 0;
  const id = () => `call_cccc0000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
  const db = () => (h.store as unknown as { db: { run(sql: string, params?: unknown[]): Promise<number> } }).db;

  /** Stores an inbound missed call, optionally with a failed text. */
  async function call(receivedAt: string, failed = false, caller = CALLER) {
    const saved = await h.store.saveDecision({
      id: id(),
      number: VOICE_NUMBER,
      direction: 'inbound',
      caller,
      callerKind: 'number',
      decision: 'ring',
      answer: '{}',
      state: 'missed',
      missReason: 'no_answer',
      receivedAt,
    });
    if (failed) await db().run("UPDATE calls SET text_status = 'failed' WHERE id = ?", [saved.id]);
    return saved.id;
  }

  async function reply(caller: string, receivedAt: string, status: 'open' | 'handled' = 'open') {
    await h.store.addReply({ id: `reply-${++counter}`, caller, callId: null, text: 'Hello', channel: 'sms', kind: 'reply', keyword: null, status, messageId: null, receivedAt });
  }

  beforeEach(async () => {
    h = await createHarness();
    h.at(NOW_AT);
  });

  test('counts every call of the day and every failed text, not only the newest 500 rows', async () => {
    for (let i = 0; i < 120; i++) await call('2026-12-06T15:00:00.000Z', true);
    for (let i = 0; i < 650; i++) await call(new Date(Date.parse('2026-12-07T05:00:00.000Z') + i * 1000).toISOString(), i < 130);
    const body = (await h.call('GET', '/api/admin/summary')).body;
    assert.equal(body.today.calls, 650);
    assert.equal(body.today.failed, 130);
    assert.deepEqual(body.allTime, { failed: 250 });
  });

  test('counts every open reply', async () => {
    for (let i = 0; i < 521; i++) await reply(OTHER_CALLER, new Date(Date.parse(NOW_AT) - i * 1000).toISOString());
    await reply(OTHER_CALLER, NOW_AT, 'handled');
    assert.equal((await h.call('GET', '/api/admin/summary')).body.repliesOpen, 521);
  });

  test('a call detail shows an old reply from that caller behind 520 newer ones', async () => {
    const callId = await call('2026-12-01T15:00:00.000Z');
    await reply(CALLER, '2026-12-01T16:00:00.000Z');
    for (let i = 0; i < 520; i++) await reply(OTHER_CALLER, new Date(Date.parse(NOW_AT) - i * 1000).toISOString());
    const replies = (await h.call('GET', `/api/admin/calls/${callId}`)).body.replies;
    assert.equal(replies.length, 1);
    assert.equal(replies[0].receivedAt, '2026-12-01T16:00:00.000Z');
  });

  test('a day that springs forward is 23 hours long in the business time zone', async () => {
    // America/New_York, 8 March 2026: midnight is 05:00Z and the next midnight is 04:00Z on 9 March.
    h.at('2026-03-08T18:00:00Z');
    await call('2026-03-08T04:59:59.000Z');
    await call('2026-03-08T05:00:00.000Z');
    await call('2026-03-09T03:59:59.000Z');
    await call('2026-03-09T04:00:00.000Z');
    assert.equal((await h.call('GET', '/api/admin/summary')).body.today.calls, 2);
  });

  test('a day that falls back is 25 hours long in the business time zone', async () => {
    // America/New_York, 1 November 2026: midnight is 04:00Z and the next midnight is 05:00Z on 2 November.
    h.at('2026-11-01T18:00:00Z');
    await call('2026-11-01T03:59:59.000Z');
    await call('2026-11-01T04:00:00.000Z');
    await call('2026-11-02T04:30:00.000Z');
    await call('2026-11-02T05:00:00.000Z');
    assert.equal((await h.call('GET', '/api/admin/summary')).body.today.calls, 2);
  });
});

describe('call lists and details', () => {
  let h: Harness;
  let ids: Seeded;
  beforeEach(async () => {
    h = await createHarness();
    ids = await seed(h);
  });

  test('the call list holds every call of every day', async () => {
    const res = await h.call('GET', '/api/admin/calls');
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 5);
  });

  test('the call list masks every number', async () => {
    const res = await h.call('GET', '/api/admin/calls');
    assertNoFullNumber(res.body, 'call list');
    const texted = res.body.find((c: { id: string }) => c.id === ids.texted);
    assert.equal(texted.phone, '+1 *** *** 0142');
  });

  test('no list payload contains a full number', async () => {
    for (const path of ['/api/admin/calls', '/api/admin/replies', '/api/admin/summary', '/api/admin/settings']) {
      assertNoFullNumber((await h.call('GET', path)).body, path);
    }
  });

  test('a call in the list shows its outcome and the state of its text', async () => {
    const rows: { id: string; outcome: string; text: { status: string; skipReason: string | null } }[] = (await h.call('GET', '/api/admin/calls')).body;
    const by = (id: string) => rows.find((r) => r.id === id);
    assert.equal(by(ids.texted)?.outcome, 'missed');
    assert.equal(by(ids.texted)?.text.status, 'delivered');
    assert.equal(by(ids.answered)?.outcome, 'answered');
    assert.equal(by(ids.skipped)?.text.status, 'skipped');
    assert.equal(by(ids.skipped)?.text.skipReason, 'hidden_number');
    assert.equal(by(ids.failed)?.text.status, 'failed');
  });

  test('a hidden caller shows as a hidden number with no digits', async () => {
    const rows = (await h.call('GET', '/api/admin/calls')).body;
    const hidden = rows.find((c: { id: string }) => c.id === ids.skipped);
    assert.equal(hidden.phone, 'Hidden number');
    assert.equal(hidden.hidden, true);
  });

  test('the call detail returns the full number', async () => {
    const res = await h.call('GET', `/api/admin/calls/${ids.texted}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.phoneFull, CALLER);
    assert.equal(res.body.phone, '+1 *** *** 0142');
    assert.equal(res.body.optedOut, false);
  });

  test('the call detail has the history of the caller with masked numbers', async () => {
    await h.question({ from: { kind: 'number', number: CALLER } });
    const res = await h.call('GET', `/api/admin/calls/${ids.texted}`);
    assert.equal(res.body.history.length, 2);
    for (const entry of res.body.history) {
      assert.equal(entry.phone, '+1 *** *** 0142');
      assert.equal('phoneFull' in entry, false);
    }
  });

  test('the call detail has the replies of the caller with masked numbers', async () => {
    const res = await h.call('GET', `/api/admin/calls/${ids.texted}`);
    assert.equal(res.body.replies.length, 1);
    assert.equal(res.body.replies[0].text, 'Can I come in tomorrow morning?');
    assert.equal(res.body.replies[0].phone, '+1 *** *** 0142');
    assert.equal('phoneFull' in res.body.replies[0], false);
  });

  test('the call detail of a caller that opted out says so', async () => {
    await h.inbound('STOP');
    await h.settle();
    assert.equal((await h.call('GET', `/api/admin/calls/${ids.texted}`)).body.optedOut, true);
  });

  test('the call detail of a hidden caller has no full number and a history of one', async () => {
    const res = await h.call('GET', `/api/admin/calls/${ids.skipped}`);
    assert.equal(res.body.phoneFull, null);
    assert.equal(res.body.optedOut, false);
    assert.equal(res.body.history.length, 1);
    assert.deepEqual(res.body.replies, []);
  });

  test('the call detail of an answered call has no text', async () => {
    const res = await h.call('GET', `/api/admin/calls/${ids.answered}`);
    assert.equal(res.body.outcome, 'answered');
    assert.equal(res.body.durationSeconds, 60);
    assert.equal(res.body.text.status, 'none');
  });

  test('an unknown call answers 404', async () => {
    const res = await h.call('GET', '/api/admin/calls/call_does-not-exist');
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'Call not found.' });
  });

  test('a call id with percent encoding is decoded', async () => {
    assert.equal((await h.call('GET', `/api/admin/calls/${encodeURIComponent(ids.texted)}`)).status, 200);
  });

  test('a malformed percent sequence in a call id gives 404 and not 500', async () => {
    for (const bad of ['%', '%E0%A4%A', '%zz', 'call_%']) {
      assert.equal((await h.call('GET', `/api/admin/calls/${bad}`)).status, 404, bad);
    }
  });

  test('an encoded slash in a call id gives 404', async () => {
    assert.equal((await h.call('GET', '/api/admin/calls/a%2Fb')).status, 404);
  });

  test('a trailing slash on the list is accepted', async () => {
    assert.equal((await h.call('GET', '/api/admin/calls/')).status, 200);
  });
});

describe('CSV export', () => {
  let h: Harness;
  let ids: Seeded;
  beforeEach(async () => {
    h = await createHarness();
    ids = await seed(h);
  });

  // Reads the quoted CSV the export writes back into rows of fields.
  const parseCsv = (text: string): string[][] => {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i] as string;
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') {
          field += '"';
          i++;
        } else if (c === '"') quoted = false;
        else field += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') {
        row.push(field);
        field = '';
      } else if (c === '\r' && text[i + 1] === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
        i++;
      }
    }
    return rows;
  };

  test('calls.csv is a download with a stable header row and one row per call, numbers masked', async () => {
    const res = await h.call('GET', '/api/admin/calls.csv');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="calls.csv"');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const [header, ...rows] = parseCsv(res.body);
    assert.deepEqual(header, CALL_CSV_COLUMNS.map((c) => c.header));
    const json: { id: string; phone: string; outcome: string; text: { status: string | null } }[] = (await h.call('GET', '/api/admin/calls')).body;
    assert.deepEqual(rows.map((r) => r[0]), json.map((c) => c.id));
    const texted = rows.find((r) => r[0] === ids.texted) as string[];
    const at = (name: string) => texted[header?.indexOf(name) ?? -1];
    assert.equal(at('phone'), "'+1 *** *** 0142");
    assert.equal(at('outcome'), 'missed');
    assert.equal(at('text_status'), 'delivered');
    assertNoFullNumber(res.body, 'calls.csv');
  });

  test('replies.csv matches the reply list, and caller text cannot become a formula', async () => {
    // Later than the seeded reply, so it is first in the list rather than tied on received_at.
    h.at('2026-12-02T16:00:00Z');
    await h.inbound('=HYPERLINK("http://example.com", "Click"), see you "soon"\nthanks');
    await h.settle();
    const res = await h.call('GET', '/api/admin/replies.csv');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="replies.csv"');
    const [header, ...rows] = parseCsv(res.body);
    assert.deepEqual(header, REPLY_CSV_COLUMNS.map((c) => c.header));
    const json: { id: string; text: string }[] = (await h.call('GET', '/api/admin/replies')).body;
    assert.deepEqual(rows.map((r) => r[0]), json.map((r) => r.id));
    const text = header?.indexOf('text') ?? -1;
    assert.equal(rows[0]?.[text], `'=HYPERLINK("http://example.com", "Click"), see you "soon"\nthanks`);
    assert.equal(rows.find((r) => r[0] === ids.replyId)?.[text], 'Can I come in tomorrow morning?');
    assertNoFullNumber(res.body, 'replies.csv');
  });
});

describe('replies', () => {
  let h: Harness;
  let ids: Seeded;
  beforeEach(async () => {
    h = await createHarness();
    ids = await seed(h);
  });

  test('the reply list masks the number and shows the text', async () => {
    const res = await h.call('GET', '/api/admin/replies');
    assert.equal(res.body.length, 1);
    assert.equal(res.body[0].phone, '+1 *** *** 0142');
    assert.equal(res.body[0].status, 'open');
    assertNoFullNumber(res.body, 'reply list');
  });

  test('a keyword message shows in the list as flagged', async () => {
    await h.inbound('STOP');
    const rows = (await h.call('GET', '/api/admin/replies')).body;
    const keyword = rows.find((r: { kind: string }) => r.kind === 'keyword');
    assert.equal(keyword.keyword, 'opt_out');
    assert.equal(keyword.status, 'flagged');
  });

  test('the reply detail returns the full number', async () => {
    const res = await h.call('GET', `/api/admin/replies/${ids.replyId}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.phoneFull, CALLER);
    assert.equal(res.body.callId, ids.texted);
  });

  test('the reply list filters by status, newest first', async () => {
    h.at('2026-12-02T16:00:00Z');
    await h.inbound('Is 10am free?');
    await h.settle();
    h.at('2026-12-02T17:00:00Z');
    await h.inbound('STOP');
    await h.settle();
    await h.call('POST', `/api/admin/replies/${ids.replyId}/handled`);

    const open = await h.call('GET', '/api/admin/replies?status=open');
    assert.equal(open.status, 200);
    assert.deepEqual(
      open.body.map((r: { text: string }) => r.text),
      ['Is 10am free?'],
    );
    assertNoFullNumber(open.body, 'open reply list');

    const handled = (await h.call('GET', '/api/admin/replies?status=handled')).body;
    assert.deepEqual(
      handled.map((r: { id: string; status: string }) => [r.id, r.status]),
      [[ids.replyId, 'handled']],
    );

    const flagged = (await h.call('GET', '/api/admin/replies?status=flagged')).body;
    assert.equal(flagged.length, 1);
    assert.equal(flagged[0].kind, 'keyword');

    const all = (await h.call('GET', '/api/admin/replies')).body;
    assert.deepEqual(
      all.map((r: { status: string }) => r.status),
      ['flagged', 'open', 'handled'],
    );
  });

  test('two open replies come back newest first', async () => {
    h.at('2026-12-02T16:00:00Z');
    await h.inbound('Is 10am free?');
    await h.settle();
    const open = (await h.call('GET', '/api/admin/replies?status=open')).body;
    assert.deepEqual(
      open.map((r: { text: string }) => r.text),
      ['Is 10am free?', 'Can I come in tomorrow morning?'],
    );
  });

  test('an unknown status answers 400 instead of the whole list', async () => {
    for (const query of ['?status=nope', '?status=', '?status=OPEN']) {
      const res = await h.call('GET', `/api/admin/replies${query}`);
      assert.equal(res.status, 400, query);
      assert.deepEqual(res.body, { error: 'status must be open, handled or flagged.' }, query);
    }
  });

  test('an unknown reply answers 404', async () => {
    assert.deepEqual((await h.call('GET', '/api/admin/replies/unknown')).body, { error: 'Reply not found.' });
  });

  test('a malformed percent sequence in a reply id gives 404 and not 500', async () => {
    for (const bad of ['%', '%E0%A4%A', '%zz']) {
      assert.equal((await h.call('GET', `/api/admin/replies/${bad}`)).status, 404, bad);
      assert.equal((await h.call('POST', `/api/admin/replies/${bad}/handled`)).status, 404, bad);
      assert.equal((await h.call('POST', `/api/admin/replies/${bad}/reopen`)).status, 404, bad);
    }
  });

  test('marking a reply handled stores the time and masks the number', async () => {
    const res = await h.call('POST', `/api/admin/replies/${ids.replyId}/handled`);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'handled');
    assert.ok(res.body.handledAt);
    assert.equal(res.body.phone, '+1 *** *** 0142');
    assert.equal('phoneFull' in res.body, false);
  });

  test('reopening a handled reply clears the handled time', async () => {
    await h.call('POST', `/api/admin/replies/${ids.replyId}/handled`);
    const res = await h.call('POST', `/api/admin/replies/${ids.replyId}/reopen`);
    assert.equal(res.body.status, 'open');
    assert.equal(res.body.handledAt, null);
  });

  test('handling a reply twice keeps it handled', async () => {
    await h.call('POST', `/api/admin/replies/${ids.replyId}/handled`);
    assert.equal((await h.call('POST', `/api/admin/replies/${ids.replyId}/handled`)).body.status, 'handled');
  });

  test('a keyword message cannot be marked handled', async () => {
    await h.inbound('STOP');
    const keyword = (await h.store.listReplies(10)).find((r) => r.kind === 'keyword');
    const res = await h.call('POST', `/api/admin/replies/${keyword?.id}/handled`);
    assert.equal(res.status, 400);
    assert.match(res.body.error, /Keyword messages such as STOP and HELP/);
  });

  test('handling an unknown reply answers 404', async () => {
    assert.equal((await h.call('POST', '/api/admin/replies/unknown/handled')).status, 404);
  });

  test('a GET on the handled route does not change the reply', async () => {
    const res = await h.call('GET', `/api/admin/replies/${ids.replyId}/handled`);
    assert.equal(res.status, 404);
    assert.equal((await h.store.getReply(ids.replyId))?.status, 'open');
  });
});

describe('settings, config and routing', () => {
  test('the settings show the configured values with masked numbers', async () => {
    const h = await createHarness({ BUSINESS_HOURS: 'mon-fri 09:00-17:00', CLOSED_DATES: '2026-12-25', QUIET_HOURS: '21:00-08:00', BOOKING_LINK: 'https://maplestreetdental.test/book', PUBLIC_URL: 'https://calls.maplestreetdental.test', ALERT_WEBHOOK_URL: 'https://hooks.maplestreetdental.test/alerts', SENT_SANDBOX: 'true' });
    assert.deepEqual((await h.call('GET', '/api/admin/settings')).body, {
      businessName: 'Maple Street Dental',
      voiceNumber: '+1 *** *** 0100',
      forwardTo: '+1 *** *** 0111',
      ringSeconds: 20,
      timezone: 'America/New_York',
      businessHours: 'mon-fri 09:00-17:00',
      closedDates: ['2026-12-25'],
      quietHours: '21:00-08:00',
      textWindowHours: 12,
      dailyTextCap: 200,
      answeredMinSeconds: 1,
      bookingLink: 'https://maplestreetdental.test/book',
      template: 'missed_call_text_back',
      alertsConfigured: true,
      sandbox: true,
      publicUrl: 'https://calls.maplestreetdental.test',
    });
  });

  test('the default settings show always open, quiet hours off and the no link template', async () => {
    const body = (await (await createHarness()).call('GET', '/api/admin/settings')).body;
    assert.equal(body.businessHours, 'Always open');
    assert.equal(body.quietHours, 'Off');
    assert.equal(body.template, 'missed_call_text_back_no_link');
    assert.equal(body.bookingLink, null);
    assert.equal(body.publicUrl, null);
    assert.equal(body.alertsConfigured, false);
    assert.deepEqual(body.closedDates, []);
  });

  test('the settings have no forward number when none is set', async () => {
    const body = (await (await createHarness({ FORWARD_TO: '' })).call('GET', '/api/admin/settings')).body;
    assert.equal(body.forwardTo, null);
  });

  test('the settings do not contain a secret or the API key', async () => {
    const h = await createHarness({ ADMIN_PASSWORD: PASSWORD });
    const cookie = await h.login();
    const text = JSON.stringify((await h.admin('/api/admin/settings', cookie)).body);
    for (const secret of [PASSWORD, 'test-key', WEBHOOK_SECRET, CALLBACK_SECRET, 'whsec_']) assert.ok(!text.includes(secret), secret);
  });

  test('the public config contains the business name, the timezone and the sandbox flag only', async () => {
    const res = await (await createHarness({ SENT_SANDBOX: 'true' })).call('GET', '/api/config');
    assert.deepEqual(res.body, { businessName: 'Maple Street Dental', timezone: 'America/New_York', sandbox: true });
  });

  test('the public config contains no secret, number or password', async () => {
    const h = await createHarness({ ADMIN_PASSWORD: PASSWORD, ALERT_WEBHOOK_URL: 'https://hooks.maplestreetdental.test/alerts' });
    const text = JSON.stringify((await h.call('GET', '/api/config')).body);
    for (const secret of [PASSWORD, 'test-key', 'whsec_', VOICE_NUMBER, FRONT_DESK, 'hooks.maplestreetdental']) assert.ok(!text.includes(secret), secret);
  });

  test('an unknown admin path answers 404', async () => {
    const h = await createHarness();
    const res = await h.call('GET', '/api/admin/nothing');
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'Not found.' });
  });

  test('a known admin path with the wrong method answers 404', async () => {
    const h = await createHarness();
    for (const [method, path] of [['POST', '/api/admin/summary'], ['DELETE', '/api/admin/calls'], ['PUT', '/api/admin/settings'], ['POST', '/api/admin/calls/x']] as const) {
      assert.equal((await h.call(method, path, {})).status, 404, `${method} ${path}`);
    }
  });

  test('a path below an admin detail route answers 404', async () => {
    const h = await createHarness();
    assert.equal((await h.call('GET', '/api/admin/calls/a/b')).status, 404);
  });

  test('admin answers are not cacheable', async () => {
    const h = await createHarness();
    assert.equal((await h.call('GET', '/api/admin/summary')).headers.get('cache-control'), 'no-store');
  });

  test('a Sent server error while reading the account shows as a failed key check', async () => {
    const h = await createHarness();
    h.sent.accountFailure = sentError(500, 'Internal problem');
    const res = await h.call('GET', '/api/admin/readiness');
    assert.equal(res.status, 200);
    assert.equal(res.body.find((c: Check) => c.id === 'key').status, 'fail');
  });
});

describe('readiness', () => {
  const configured = async (env: Record<string, string> = {}) => {
    const h = await createHarness({ ADMIN_PASSWORD: PASSWORD, ...env });
    h.sent.voice = [{ number: VOICE_NUMBER, status: 'ACTIVE', callbackUrl: 'http://localhost/voice/callback', routesTo: 'callback', defaultForAppCalls: false }];
    h.sent.hooks = [{ id: 'hook-1', name: 'Missed call text-back', endpointUrl: 'http://localhost/webhooks/sent', eventTypes: ['call', 'message', 'contact'], active: true }];
    const cookie = await h.login();
    const read = async (query = '', headers: Record<string, string> = {}) => (await h.call('GET', `/api/admin/readiness${query}`, undefined, { cookie, ...headers })).body as Check[];
    return { h, read, cookie };
  };

  const detail = (checks: Check[], id: string) => checks.find((c) => c.id === id) as Check;

  test('a fully configured account shows every check as ok', async () => {
    const { read } = await configured();
    assert.deepEqual(statuses(await read()), { key: 'ok', number: 'ok', callback: 'ok', secret: 'ok', webhook: 'ok', template: 'ok', replies: 'ok', forward: 'ok', admin: 'ok', alerts: 'info' });
  });

  test('an API key that Sent rejects marks the other checks as not checked', async () => {
    const { h, read } = await configured();
    h.sent.accountFailure = sentError(401, 'Invalid API key.');
    const checks = await read('?refresh=1');
    assert.equal(detail(checks, 'key').status, 'fail');
    assert.equal(detail(checks, 'key').detail, 'Sent rejected the API key. Check SENT_DM_API_KEY.');
    for (const id of ['number', 'callback', 'webhook', 'template', 'replies']) assert.equal(detail(checks, id).status, 'warn', id);
    assert.equal(detail(checks, 'number').detail, 'Not checked because Sent did not accept the API key.');
  });

  test('an account without voice numbers fails the number check with the support hint', async () => {
    const { h, read } = await configured();
    h.sent.voice = [];
    const number = detail(await read('?refresh=1'), 'number');
    assert.equal(number.status, 'fail');
    assert.match(number.detail, /^No number has phone calls turned on\. Phone calls must be enabled for the account by Sent support/);
  });

  test('a number without calls turned on fails with a masked number', async () => {
    const { h, read } = await configured();
    h.sent.voice = [{ number: FRONT_DESK, status: 'ACTIVE', callbackUrl: null, routesTo: null, defaultForAppCalls: false }];
    const number = detail(await read('?refresh=1'), 'number');
    assert.equal(number.detail, '+1 *** *** 0100 does not have calls turned on. Run npm run setup:number.');
  });

  test('an inactive number fails the number check', async () => {
    const { h, read } = await configured();
    h.sent.voice = [{ number: VOICE_NUMBER, status: 'INACTIVE', callbackUrl: 'http://localhost/voice/callback', routesTo: 'callback', defaultForAppCalls: false }];
    assert.equal(detail(await read('?refresh=1'), 'number').detail, '+1 *** *** 0100 is inactive on Sent.');
  });

  test('a callback address that points elsewhere fails with both addresses', async () => {
    const { h, read } = await configured();
    h.sent.voice = [{ number: VOICE_NUMBER, status: 'ACTIVE', callbackUrl: 'https://old.maplestreetdental.test/voice/callback', routesTo: 'callback', defaultForAppCalls: false }];
    const callback = detail(await read('?refresh=1'), 'callback');
    assert.equal(callback.status, 'fail');
    assert.equal(callback.detail, 'The number points at https://old.maplestreetdental.test/voice/callback but this app listens at http://localhost/voice/callback. Run npm run setup:number.');
  });

  test('a number without a callback address fails the callback check', async () => {
    const { h, read } = await configured();
    h.sent.voice = [{ number: VOICE_NUMBER, status: 'ACTIVE', callbackUrl: null, routesTo: null, defaultForAppCalls: false }];
    assert.match(detail(await read('?refresh=1'), 'callback').detail, /^The number has no callback address/);
  });

  test('a number routed to a voice agent fails the callback check', async () => {
    const { h, read } = await configured();
    h.sent.voice = [{ number: VOICE_NUMBER, status: 'ACTIVE', callbackUrl: 'http://localhost/voice/callback', routesTo: 'agent', defaultForAppCalls: false }];
    const callback = detail(await read('?refresh=1'), 'callback');
    assert.equal(callback.status, 'fail');
    assert.match(callback.detail, /go to "agent" and not to this app/);
  });

  test('a missing callback secret fails the secret check', async () => {
    const { read } = await configured({ SENT_VOICE_CALLBACK_SECRET: '' });
    assert.equal(detail(await read(), 'secret').status, 'fail');
  });

  test('without an active webhook the webhook check fails', async () => {
    const { h, read } = await configured();
    h.sent.hooks = [];
    const webhook = detail(await read('?refresh=1'), 'webhook');
    assert.equal(webhook.status, 'fail');
    assert.match(webhook.detail, /^No active webhook sends call and message events to http:\/\/localhost\/webhooks\/sent\./);
  });

  test('an inactive webhook does not count', async () => {
    const { h, read } = await configured();
    h.sent.hooks = [{ id: 'hook-1', name: 'x', endpointUrl: 'http://localhost/webhooks/sent', eventTypes: ['call', 'message'], active: false }];
    assert.equal(detail(await read('?refresh=1'), 'webhook').status, 'fail');
  });

  test('a webhook that misses an event type is a warning that names it', async () => {
    const { h, read } = await configured();
    h.sent.hooks = [{ id: 'hook-1', name: 'x', endpointUrl: 'http://localhost/webhooks/sent', eventTypes: ['call'], active: true }];
    const webhook = detail(await read('?refresh=1'), 'webhook');
    assert.equal(webhook.status, 'warn');
    assert.match(webhook.detail, /misses the message events/);
  });

  test('a webhook without a secret here is a warning', async () => {
    const { read } = await configured({ SENT_DM_WEBHOOK_SECRET: '' });
    assert.equal(detail(await read(), 'webhook').status, 'warn');
  });

  test('a template that is still pending is a warning', async () => {
    const { h, read } = await configured();
    h.sent.templateStatus.set('missed_call_text_back_no_link', 'PENDING');
    const template = detail(await read('?refresh=1'), 'template');
    assert.equal(template.status, 'warn');
    assert.equal(template.detail, '"missed_call_text_back_no_link" is pending. Sent blocks texts until it is approved.');
  });

  test('a template that does not exist fails and names the setup command', async () => {
    const { h, read } = await configured();
    h.sent.templateStatus.delete('missed_call_text_back_no_link');
    const template = detail(await read('?refresh=1'), 'template');
    assert.equal(template.status, 'fail');
    assert.equal(template.detail, '"missed_call_text_back_no_link" does not exist on the account. Run npm run setup:templates.');
  });

  test('the template check follows the booking link setting', async () => {
    const { read } = await configured({ BOOKING_LINK: 'https://maplestreetdental.test/book' });
    assert.equal(detail(await read(), 'template').detail, '"missed_call_text_back" is approved.');
  });

  test('an account that cannot receive replies is a warning', async () => {
    const { h, read } = await configured();
    h.sent.canReceiveReplies = false;
    assert.equal(detail(await read('?refresh=1'), 'replies').status, 'warn');
  });

  test('a missing FORWARD_TO is a warning', async () => {
    const { read } = await configured({ FORWARD_TO: '' });
    assert.equal(detail(await read(), 'forward').status, 'warn');
  });

  test('a short admin password is a warning and a missing one is too', async () => {
    const short = await configured({ ADMIN_PASSWORD: 'short' });
    assert.equal(detail(await short.read(), 'admin').status, 'warn');
    const none = await createHarness();
    assert.equal(detail((await none.call('GET', '/api/admin/readiness')).body, 'admin').status, 'warn');
  });

  test('sandbox mode adds a warning check', async () => {
    const { read } = await configured({ SENT_SANDBOX: 'true' });
    assert.equal(detail(await read(), 'sandbox').status, 'warn');
  });

  test('an alert address changes the alert check text', async () => {
    const { read } = await configured({ ALERT_WEBHOOK_URL: 'https://hooks.maplestreetdental.test/alerts' });
    assert.match(detail(await read(), 'alerts').detail, /posted to ALERT_WEBHOOK_URL/);
  });

  test('the answer is cached for 30 seconds and refresh=1 reads again', async () => {
    const { h, read } = await configured();
    let reads = 0;
    const account = h.sent.account.bind(h.sent);
    h.sent.account = async () => {
      reads++;
      return account();
    };
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      await read();
      await read();
      assert.equal(reads, 1);
      await read('?refresh=1');
      assert.equal(reads, 2);
      mock.timers.tick(29_000);
      await read();
      assert.equal(reads, 2);
      mock.timers.tick(2000);
      await read();
      assert.equal(reads, 3);
    } finally {
      mock.timers.reset();
    }
  });

  test('a cached answer hides a change until it is refreshed', async () => {
    const { h, read } = await configured();
    assert.equal(detail(await read(), 'number').status, 'ok');
    h.sent.voice = [];
    assert.equal(detail(await read(), 'number').status, 'ok');
    assert.equal(detail(await read('?refresh=1'), 'number').status, 'fail');
  });

  test('the address comes from the request when PUBLIC_URL is not set', async () => {
    const { read } = await configured();
    assert.equal(detail(await read(), 'callback').detail, 'Sent asks http://localhost/voice/callback about each call.');
  });

  test('the address comes from x-forwarded-host and defaults to https', async () => {
    const { h, read } = await configured();
    h.sent.voice = [{ number: VOICE_NUMBER, status: 'ACTIVE', callbackUrl: 'https://calls.maplestreetdental.test/voice/callback', routesTo: 'callback', defaultForAppCalls: false }];
    const callback = detail(await read('', { 'x-forwarded-host': 'calls.maplestreetdental.test' }), 'callback');
    assert.equal(callback.status, 'ok');
    assert.equal(callback.detail, 'Sent asks https://calls.maplestreetdental.test/voice/callback about each call.');
  });

  test('x-forwarded-proto decides the scheme and the first host of a list is used', async () => {
    const { h, read } = await configured();
    h.sent.voice = [{ number: VOICE_NUMBER, status: 'ACTIVE', callbackUrl: 'http://calls.maplestreetdental.test/voice/callback', routesTo: 'callback', defaultForAppCalls: false }];
    const callback = detail(await read('', { 'x-forwarded-host': 'calls.maplestreetdental.test, proxy.internal', 'x-forwarded-proto': 'http, https' }), 'callback');
    assert.equal(callback.status, 'ok');
  });

  test('a different origin is not served from the cache', async () => {
    const { h, read } = await configured();
    h.sent.voice = [{ number: VOICE_NUMBER, status: 'ACTIVE', callbackUrl: 'https://calls.maplestreetdental.test/voice/callback', routesTo: 'callback', defaultForAppCalls: false }];
    assert.equal(detail(await read(), 'callback').status, 'fail');
    assert.equal(detail(await read('', { 'x-forwarded-host': 'calls.maplestreetdental.test' }), 'callback').status, 'ok');
  });

  test('PUBLIC_URL wins over forwarded headers', async () => {
    const { h, read } = await configured({ PUBLIC_URL: 'https://calls.maplestreetdental.test' });
    h.sent.voice = [{ number: VOICE_NUMBER, status: 'ACTIVE', callbackUrl: 'https://calls.maplestreetdental.test/voice/callback', routesTo: 'callback', defaultForAppCalls: false }];
    h.sent.hooks = [{ id: 'hook-1', name: 'x', endpointUrl: 'https://calls.maplestreetdental.test/webhooks/sent', eventTypes: ['call', 'message'], active: true }];
    const checks = await read('', { 'x-forwarded-host': 'attacker.example.test' });
    assert.equal(detail(checks, 'callback').status, 'ok');
    assert.equal(detail(checks, 'webhook').status, 'ok');
  });

  test('the readiness payload has no full number', async () => {
    const { read } = await configured();
    assertNoFullNumber(await read(), 'readiness');
  });
});
