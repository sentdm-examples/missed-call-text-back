import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { createAlerts } from '../src/alerts';
import type { Store, TextStatus } from '../src/store';
import { CALLER, createHarness, type Harness, OTHER_CALLER, openTestStore, quietConsole } from './helpers';

const WORKERS = 8;
const ROUNDS = 20;
const HOUR = 3_600_000;
const DAY = '2026-12-02';
const ALERT_URL = 'https://hooks.maplestreetdental.test/alerts';
const TABLES = ['calls', 'text_claims', 'daily_counts', 'opt_outs', 'replies', 'alerts', 'seen_events'];

let restore: () => void;
let store: Store;
beforeEach(async () => {
  restore = quietConsole();
  store = await openTestStore();
});
afterEach(() => restore());

const parallel = <T>(count: number, work: (index: number) => Promise<T>) => Promise.all(Array.from({ length: count }, (_, index) => work(index)));

/** A promise that the test settles from outside. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Runs the body for every round on an empty database and names the round when it fails. */
async function rounds(body: (round: number) => Promise<void>) {
  const db = (store as unknown as { db: { run(sql: string): Promise<number> } }).db;
  for (let round = 1; round <= ROUNDS; round++) {
    for (const table of TABLES) await db.run(`DELETE FROM ${table}`);
    try {
      await body(round);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`round ${round} of ${ROUNDS} failed: ${message}`, { cause: err });
    }
  }
}

const harness = (env: Record<string, string> = {}) => createHarness(env, { store });
const callers = (count: number) => Array.from({ length: count }, (_, i) => `+1415555012${i}`);
const counts = (values: string[]) => {
  const found: Record<string, number> = {};
  for (const value of values) found[value] = (found[value] ?? 0) + 1;
  return found;
};

async function missedCall(h: Harness, caller = CALLER) {
  const callId = h.newCallId();
  const answer = await h.question({ callId, from: { kind: 'number', number: caller } });
  assert.equal(answer.status, 200);
  return callId;
}

const noAnswer = (h: Harness, callId: string, options = {}) => h.callEvent('call.failed', callId, { reason: 'no_answer' }, options);

async function missedRow(id: string, caller = CALLER) {
  return store.saveDecision({ id, number: '+14155550100', direction: 'inbound', caller, callerKind: 'number', decision: 'ring', answer: '{}', state: 'missed', missReason: 'no_answer', receivedAt: new Date().toISOString() });
}

const claimInput = (id: string, caller: string, overrides = {}) => ({ callId: id, caller, now: new Date(), windowMs: 12 * HOUR, day: DAY, dailyCap: 200, ...overrides });

describe('claims in the store', () => {
  test('eight claims for one call give one claimed and seven already', async () => {
    await rounds(async () => {
      const call = await missedRow('call_dddd0000-0000-4000-8000-000000000001');
      const results = await parallel(WORKERS, () => store.claimText(claimInput(call.id, CALLER)));
      assert.deepEqual(counts(results), { claimed: 1, already: WORKERS - 1 });
    });
  });

  test('eight calls from one caller give one claimed and seven window', async () => {
    await rounds(async () => {
      const calls = await Promise.all(Array.from({ length: WORKERS }, (_, i) => missedRow(`call_dddd0000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`)));
      const results = await parallel(WORKERS, (i) => store.claimText(claimInput((calls[i] as { id: string }).id, CALLER)));
      assert.deepEqual(counts(results), { claimed: 1, window: WORKERS - 1 });
      assert.equal(await store.dailyCount(DAY), 1);
      const statuses = (await store.listCalls(20)).map((c) => c.textStatus);
      assert.deepEqual(counts(statuses), { pending: 1, none: WORKERS - 1 });
    });
  });

  test('a cap of three with eight callers gives three claimed and five cap', async () => {
    await rounds(async () => {
      const numbers = callers(WORKERS);
      const calls = await Promise.all(numbers.map((n, i) => missedRow(`call_dddd0000-0000-4000-8000-0000000002${String(i).padStart(2, '0')}`, n)));
      const results = await parallel(WORKERS, (i) => store.claimText(claimInput((calls[i] as { id: string }).id, numbers[i] as string, { dailyCap: 3 })));
      assert.deepEqual(counts(results), { claimed: 3, cap: WORKERS - 3 });
      assert.equal(await store.dailyCount(DAY), 3);
    });
  });

  test('eight parallel cap refunds for one call refund exactly once', async () => {
    await rounds(async () => {
      const call = await missedRow('call_dddd0000-0000-4000-8000-000000000003');
      const other = await missedRow('call_dddd0000-0000-4000-8000-000000000004', OTHER_CALLER);
      assert.equal(await store.claimText(claimInput(call.id, CALLER)), 'claimed');
      assert.equal(await store.claimText(claimInput(other.id, OTHER_CALLER)), 'claimed');
      assert.equal(await store.dailyCount(DAY), 2);
      const results = await parallel(WORKERS, () => store.refundCap(call.id));
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal(await store.dailyCount(DAY), 1);
    });
  });

  test('eight workers starting the same pending text give one winner', async () => {
    await rounds(async () => {
      const call = await missedRow('call_dddd0000-0000-4000-8000-000000000003');
      await store.claimText(claimInput(call.id, CALLER));
      const stale = new Date(Date.now() - 60_000).toISOString();
      const results = await parallel(WORKERS, () => store.startSending(call.id, stale));
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal((await store.getCall(call.id))?.textAttempts, 1);
    });
  });

  test('eight workers claiming one event id give one winner', async () => {
    await rounds(async () => {
      const results = await parallel(WORKERS, () => store.claimEvent('evt-shared'));
      assert.equal(results.filter(Boolean).length, 1);
    });
  });

  test('eight workers adding the same inbound message give one reply', async () => {
    await rounds(async (round) => {
      const results = await parallel(WORKERS, (i) => store.addReply({ id: `reply-${round}-${i}`, caller: CALLER, callId: null, text: 'Hello', channel: 'sms', kind: 'reply', keyword: null, status: 'open', messageId: 'inbound-shared', receivedAt: new Date().toISOString() }));
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal((await store.listReplies(20)).length, 1);
    });
  });

  test('eight workers enqueueing the same alert give one alert', async () => {
    await rounds(async () => {
      const results = await parallel(WORKERS, () => store.enqueueAlert('missed:shared', 'Missed call', new Date()));
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal((await store.listAlerts(20)).length, 1);
    });
  });

  test('eight workers claiming alerts take each alert once', async () => {
    await rounds(async () => {
      for (let i = 0; i < 5; i++) await store.enqueueAlert(`missed:${i}`, `Missed call ${i}`, new Date(Date.now() - 1000));
      const taken = (await parallel(WORKERS, () => store.claimAlerts(new Date(), 60_000, 10))).flat().map((a) => a.id);
      assert.deepEqual(taken.sort(), ['missed:0', 'missed:1', 'missed:2', 'missed:3', 'missed:4']);
    });
  });
});

describe('message status updates', () => {
  const sentText = async (messageId: string) => {
    const call = await missedRow(`call_eeee0000-0000-4000-8000-${messageId.padStart(12, '0')}`);
    await store.claimText(claimInput(call.id, CALLER));
    await store.startSending(call.id, new Date(Date.now() + HOUR).toISOString());
    await store.recordSent(call.id, messageId, 'queued', null);
    return call.id;
  };

  const shuffled = <T>(items: T[]) => [...items].sort(() => Math.random() - 0.5);

  test('parallel progress updates in any order end at read', async () => {
    await rounds(async () => {
      const id = await sentText('1');
      const statuses: TextStatus[] = ['queued', 'processed', 'routed', 'sent', 'delivered', 'read', 'sent', 'delivered'];
      await Promise.all(shuffled(statuses).map((status) => store.setMessageStatus('1', status)));
      assert.equal((await store.getCall(id))?.textStatus, 'read');
    });
  });

  test('parallel progress and failure updates end in a legal status', async () => {
    await rounds(async () => {
      const id = await sentText('2');
      const statuses: TextStatus[] = ['queued', 'sent', 'delivered', 'read', 'failed', 'filtered', 'delivered', 'failed'];
      await Promise.all(shuffled(statuses).map((status) => store.setMessageStatus('2', status)));
      const final = (await store.getCall(id))?.textStatus;
      assert.ok(final === 'read' || final === 'failed' || final === 'filtered', `final status ${final}`);
    });
  });

  test('parallel webhook events for one message end at delivered', async () => {
    await rounds(async () => {
      const h = await harness();
      const callId = await missedCall(h);
      await noAnswer(h, callId);
      await h.settle();
      const messageId = (await store.getCall(callId))?.textMessageId as string;
      const names = ['message.sent', 'message.delivered', 'message.sent', 'message.routed', 'message.delivered', 'message.processed', 'message.sent', 'message.delivered'];
      const replies = await parallel(WORKERS, (i) => h.messageEvent(names[i] as string, messageId));
      assert.ok(replies.every((r) => r.status === 200));
      assert.equal((await store.getCall(callId))?.textStatus, 'delivered');
    });
  });
});

describe('text-back through the HTTP routes', () => {
  test('eight different calls from one caller give exactly one text', async () => {
    await rounds(async () => {
      const h = await harness();
      const ids = await parallel(WORKERS, async () => {
        const id = await missedCall(h);
        const event = await noAnswer(h, id);
        assert.equal(event.status, 200);
        return id;
      });
      await h.settle();
      assert.equal(h.sent.sends.length, 1);
      const rows = await Promise.all(ids.map((id) => store.getCall(id)));
      const reasons = rows.map((c) => (c?.textMessageId ? 'texted' : `${c?.textStatus}:${c?.textSkipReason}`));
      assert.deepEqual(counts(reasons), { texted: 1, 'skipped:recent_text': WORKERS - 1 });
    });
  });

  test('one call with eight duplicate webhooks that have different ids gives one text and one alert', async () => {
    await rounds(async () => {
      const h = await harness({ ALERT_WEBHOOK_URL: ALERT_URL });
      const callId = await missedCall(h);
      const replies = await parallel(WORKERS, () => noAnswer(h, callId));
      assert.ok(replies.every((r) => r.status === 200));
      await h.settle();
      assert.equal(h.sent.sends.length, 1);
      assert.equal(h.alertRequests.length, 1);
      assert.equal((await store.getCall(callId))?.state, 'missed');
    });
  });

  test('eight webhooks with the same webhook id are processed once', async () => {
    await rounds(async () => {
      const h = await harness();
      const callId = await missedCall(h);
      const replies = await parallel(WORKERS, () => noAnswer(h, callId, { id: 'evt-shared' }));
      assert.ok(replies.every((r) => r.status === 200));
      assert.equal(replies.filter((r) => r.body.duplicate !== true).length, 1);
      assert.equal(replies.filter((r) => r.body.duplicate === true).length, WORKERS - 1);
      await h.settle();
      assert.equal(h.sent.sends.length, 1);
    });
  });

  test('a cap of three with eight different callers gives three texts and five daily cap skips', async () => {
    await rounds(async () => {
      const h = await harness({ DAILY_TEXT_CAP: '3' });
      const numbers = callers(WORKERS);
      const ids = await parallel(WORKERS, async (i) => {
        const id = await missedCall(h, numbers[i] as string);
        await noAnswer(h, id);
        return id;
      });
      await h.settle();
      assert.equal(h.sent.sends.length, 3);
      const rows = await Promise.all(ids.map((id) => store.getCall(id)));
      const reasons = rows.map((c) => (c?.textMessageId ? 'texted' : `${c?.textStatus}:${c?.textSkipReason}`));
      assert.deepEqual(counts(reasons), { texted: 3, 'skipped:daily_cap': WORKERS - 3 });
    });
  });

  test('eight parallel callbacks with one call id give the same answer and one row', async () => {
    await rounds(async () => {
      const h = await harness();
      const callId = h.newCallId();
      const replies = await parallel(WORKERS, () => h.question({ callId }));
      assert.ok(replies.every((r) => r.status === 200));
      const answers = new Set(replies.map((r) => JSON.stringify(r.body)));
      assert.equal(answers.size, 1);
      const rows = await store.listCalls(20);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.attempts, WORKERS);
    });
  });

  test('eight parallel callbacks after hours give one text and one alert', async () => {
    await rounds(async () => {
      const h = await harness({ BUSINESS_HOURS: 'mon-fri 09:00-17:00', ALERT_WEBHOOK_URL: ALERT_URL });
      h.at('2026-12-06T15:00:00Z');
      const callId = h.newCallId();
      const replies = await parallel(WORKERS, () => h.question({ callId }));
      assert.ok(replies.every((r) => r.status === 200 && r.body.action.action === 'hangup'));
      await h.settle();
      assert.equal(h.sent.sends.length, 1);
      assert.equal(h.alertRequests.length, 1);
      assert.equal((await store.getCall(callId))?.state, 'missed');
    });
  });

  test('eight parallel recover runs send a stuck text once', async () => {
    await rounds(async () => {
      const h = await harness();
      const call = await missedRow(h.newCallId());
      await store.claimText(claimInput(call.id, CALLER, { now: new Date(Date.now() - 5 * 60_000) }));
      await parallel(WORKERS, () => h.app.texts.recover());
      assert.equal(h.sent.sends.length, 1);
      assert.equal((await store.getCall(call.id))?.textStatus, 'queued');
    });
  });
});

describe('alert delivery', () => {
  const fetcherFor = (calls: string[]) =>
    (async (_url: string, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body)).text);
      return new Response('ok');
    }) as unknown as typeof fetch;

  const background = () => undefined;

  const seed = async () => {
    for (let i = 0; i < 5; i++) await store.enqueueAlert(`missed:${i}`, `Missed call ${i}`, new Date(Date.now() - 1000));
  };

  test('eight drains on separate instances deliver each alert once', async () => {
    await rounds(async () => {
      await seed();
      const delivered: string[] = [];
      const instances = Array.from({ length: WORKERS }, () => createAlerts({ store, config: { alertWebhookUrl: ALERT_URL }, fetcher: fetcherFor(delivered), background }));
      await Promise.all(instances.map((alerts) => alerts.drain()));
      assert.deepEqual(delivered.sort(), ['Missed call 0', 'Missed call 1', 'Missed call 2', 'Missed call 3', 'Missed call 4']);
      assert.ok((await store.listAlerts(20)).every((a) => a.state === 'sent' && a.attempts === 1));
    });
  });

  test('eight drains on one instance deliver each alert once', async () => {
    await rounds(async () => {
      await seed();
      const delivered: string[] = [];
      const alerts = createAlerts({ store, config: { alertWebhookUrl: ALERT_URL }, fetcher: fetcherFor(delivered), background });
      await parallel(WORKERS, () => alerts.drain());
      assert.equal(delivered.length, 5);
    });
  });
});

describe('opt-out while a text goes out', () => {
  const QUIET = { QUIET_HOURS: '21:00-08:00' };
  const QUIET_NIGHT = '2026-12-03T03:30:00Z';

  const assertNothingLeftToSend = async (h: Harness) => {
    const rows = await store.callsFromCaller(CALLER, 20);
    for (const row of rows) assert.ok(!['pending', 'sending', 'scheduled'].includes(row.textStatus), `call ${row.id} is ${row.textStatus}`);
    assert.equal(h.sent.sends.length - h.sent.cancels.length <= 0, true, `${h.sent.sends.length} sent and ${h.sent.cancels.length} cancelled`);
  };

  test('a STOP and a missed call at the same time never leave a scheduled text', async () => {
    await rounds(async () => {
      const h = await harness(QUIET);
      h.at(QUIET_NIGHT);
      const callId = await missedCall(h);
      const [event, stop] = await Promise.all([noAnswer(h, callId), h.inbound('STOP')]);
      assert.equal(event.status, 200);
      assert.equal(stop.status, 200);
      await h.settle();
      assert.equal(await store.isOptedOut(CALLER), true);
      await assertNothingLeftToSend(h);
    });
  });

  test('a call that misses after the STOP is skipped as opted out', async () => {
    await rounds(async () => {
      const h = await harness(QUIET);
      h.at(QUIET_NIGHT);
      await Promise.all([h.inbound('STOP'), missedCall(h, OTHER_CALLER)]);
      const later = await missedCall(h);
      await noAnswer(h, later);
      await h.settle();
      const call = await store.getCall(later);
      assert.equal(call?.textSkipReason, 'opted_out');
      assert.equal(h.sent.sends.length, 0);
    });
  });

  test('a STOP that arrives while the text is being sent cancels the scheduled text', async () => {
    const h = await harness(QUIET);
    h.at(QUIET_NIGHT);
    const callId = await missedCall(h);
    const release = h.sent.holdSends();
    const entered = deferred();
    const realSend = h.sent.send.bind(h.sent);
    h.sent.send = async (request) => {
      entered.resolve();
      return realSend(request);
    };
    await noAnswer(h, callId);
    await entered.promise;
    assert.equal((await h.inbound('STOP')).status, 200);
    release();
    await h.settle();
    assert.equal(h.sent.sends.length, 1);
    assert.deepEqual(h.sent.cancels, [h.sent.sends[0]?.id]);
    assert.equal((await store.getCall(callId))?.textStatus, 'cancelled');
  });

  test('a STOP that arrives between the opt-out check and the claim stops an immediate text', async () => {
    const h = await harness();
    const callId = await missedCall(h);
    const realCheck = store.isOptedOut.bind(store);
    const gate = deferred();
    const checked = deferred();
    let first = true;
    store.isOptedOut = async (phone) => {
      const answer = await realCheck(phone);
      if (first) {
        first = false;
        checked.resolve();
        await gate.promise;
      }
      return answer;
    };
    try {
      const event = noAnswer(h, callId);
      await checked.promise;
      assert.equal((await h.inbound('STOP')).status, 200);
      gate.resolve();
      await event;
      await h.settle();
    } finally {
      store.isOptedOut = realCheck;
    }
    assert.equal(h.sent.sends.length, 0);
    assert.notEqual((await store.getCall(callId))?.textStatus, 'queued');
  });
});
