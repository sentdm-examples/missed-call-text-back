import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { classifyReply } from '../src/replies';
import { CALLER, createHarness, type Harness, OTHER_CALLER, quietConsole } from './helpers';

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

async function texted(h: Harness, caller = CALLER): Promise<string> {
  const callId = h.newCallId();
  await h.question({ callId, from: { kind: 'number', number: caller } });
  await h.callEvent('call.failed', callId, { reason: 'no_answer' });
  await h.settle();
  return callId;
}

async function replies(h: Harness) {
  return h.store.listReplies(50);
}

const contactEvent = (h: Harness, event: string, from: string) => h.webhook({ field: 'contact', event, timestamp: new Date().toISOString(), payload: { from } });

describe('replies from people we texted', () => {
  test('a reply from a texted number opens an item', async () => {
    const h = await createHarness();
    await texted(h);
    const res = await h.inbound('Can I come in at 3 pm?');
    assert.equal(res.status, 200);
    const [item, ...rest] = await replies(h);
    assert.equal(rest.length, 0);
    assert.equal(item?.status, 'open');
    assert.equal(item?.kind, 'reply');
    assert.equal(item?.keyword, null);
    assert.equal(item?.text, 'Can I come in at 3 pm?');
    assert.equal(item?.caller, CALLER);
    assert.equal(item?.handledAt, null);
  });

  test('the item points at the call that was texted', async () => {
    const h = await createHarness();
    const callId = await texted(h);
    await h.inbound('Yes please call me');
    assert.equal((await replies(h))[0]?.callId, callId);
  });

  test('the item points at the latest call when the caller phoned twice', async () => {
    const h = await createHarness({ TEXT_WINDOW_HOURS: '0.05' });
    await texted(h);
    h.at(new Date(Date.now() + 10 * 60_000));
    const second = await texted(h);
    await h.inbound('Call me back');
    assert.equal((await replies(h))[0]?.callId, second);
  });

  test('the channel of the reply is stored', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('Hello', CALLER, { channel: 'WhatsApp' });
    assert.equal((await replies(h))[0]?.channel, 'whatsapp');
  });

  test('an unknown channel is stored as empty', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('Hello', CALLER, { channel: 'carrier-pigeon' });
    assert.equal((await replies(h))[0]?.channel, null);
  });

  test('a reply from a number we never texted is ignored', async () => {
    const h = await createHarness();
    await texted(h);
    const res = await h.inbound('Hello there', OTHER_CALLER);
    assert.equal(res.status, 200);
    assert.deepEqual(await replies(h), []);
  });

  test('a reply from a caller whose text was skipped is ignored', async () => {
    const h = await createHarness();
    await h.store.setOptOut(CALLER, 'keyword', new Date());
    await texted(h);
    await h.inbound('Hello there');
    assert.deepEqual(await replies(h), []);
  });

  test('accented text is stored unchanged', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('Je voudrais un rendez-vous demain, merci beaucoup. Ça va être génial.');
    assert.equal((await replies(h))[0]?.text, 'Je voudrais un rendez-vous demain, merci beaucoup. Ça va être génial.');
  });

  test('text longer than 1000 characters is cut at 1000', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('a'.repeat(1500));
    assert.equal((await replies(h))[0]?.text.length, 1000);
  });

  test('surrounding whitespace is trimmed', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('   see you soon \n');
    assert.equal((await replies(h))[0]?.text, 'see you soon');
  });

  test('a number without a plus is normalised and matched', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('Hello', '4155550142');
    const [item] = await replies(h);
    assert.equal(item?.caller, CALLER);
  });

  test('a formatted national number is normalised and matched', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('Hello', '(415) 555-0142');
    assert.equal((await replies(h))[0]?.caller, CALLER);
  });

  test('an event without a usable number is ignored', async () => {
    const h = await createHarness();
    await texted(h);
    const res = await h.inbound('Hello', 'not a number');
    assert.equal(res.status, 200);
    assert.deepEqual(await replies(h), []);
  });

  test('the same message id delivered twice gives one item', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('Hello', CALLER, { message_id: 'in-1' });
    await h.inbound('Hello', CALLER, { message_id: 'in-1' });
    assert.equal((await replies(h)).length, 1);
  });

  test('two different messages give two items', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('First', CALLER, { message_id: 'in-1' });
    await h.inbound('Second', CALLER, { message_id: 'in-2' });
    assert.equal((await replies(h)).length, 2);
  });

  test('the same webhook id delivered twice gives one item', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('Hello', CALLER, {}, { id: 'evt-reply' });
    const second = await h.inbound('Hello', CALLER, {}, { id: 'evt-reply' });
    assert.equal(second.body.duplicate, true);
    assert.equal((await replies(h)).length, 1);
  });
});

describe('keywords', () => {
  for (const word of ['STOP', 'stop', 'Stop.', 'cancel', 'unsubscribe', 'quit', 'end', 'STOPALL', ' stop ']) {
    test(`"${word}" is flagged as an opt out and stored`, async () => {
      const h = await createHarness();
      await texted(h);
      await h.inbound(word);
      const [item] = await replies(h);
      assert.equal(item?.kind, 'keyword');
      assert.equal(item?.keyword, 'opt_out');
      assert.equal(item?.status, 'flagged');
      assert.equal(await h.store.isOptedOut(CALLER), true);
    });
  }

  for (const word of ['START', 'unstop', 'Subscribe']) {
    test(`"${word}" clears an opt out and is flagged`, async () => {
      const h = await createHarness();
      await texted(h);
      await h.inbound('STOP');
      assert.equal(await h.store.isOptedOut(CALLER), true);
      await h.inbound(word);
      assert.equal(await h.store.isOptedOut(CALLER), false);
      const items = await replies(h);
      assert.equal(items.length, 2);
      assert.ok(items.some((item) => item.keyword === 'opt_in' && item.status === 'flagged'));
    });
  }

  for (const word of ['HELP', 'info', 'Help!']) {
    test(`"${word}" is flagged as help without an opt out`, async () => {
      const h = await createHarness();
      await texted(h);
      await h.inbound(word);
      const [item] = await replies(h);
      assert.equal(item?.kind, 'keyword');
      assert.equal(item?.keyword, 'help');
      assert.equal(item?.status, 'flagged');
      assert.equal(await h.store.isOptedOut(CALLER), false);
    });
  }

  test('"yes" is an ordinary reply', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('yes');
    const [item] = await replies(h);
    assert.equal(item?.kind, 'reply');
    assert.equal(item?.status, 'open');
    assert.equal(item?.keyword, null);
  });

  test('"yes" does not clear an opt out', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('STOP');
    await h.inbound('yes');
    assert.equal(await h.store.isOptedOut(CALLER), true);
  });

  test('"please stop" is an ordinary reply and does not opt out', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('please stop');
    const [item] = await replies(h);
    assert.equal(item?.kind, 'reply');
    assert.equal(item?.status, 'open');
    assert.equal(await h.store.isOptedOut(CALLER), false);
  });

  test('"stop calling me about this" is an ordinary reply', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('stop calling me about this');
    assert.equal(await h.store.isOptedOut(CALLER), false);
  });

  test('STOP from a number that was never texted stores the opt out without an item', async () => {
    const h = await createHarness();
    await h.inbound('STOP', OTHER_CALLER);
    assert.equal(await h.store.isOptedOut(OTHER_CALLER), true);
    assert.deepEqual(await replies(h), []);
  });

  test('STOP twice stores one opt out', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('STOP');
    await h.inbound('STOP');
    assert.equal((await h.store.listOptOuts()).length, 1);
  });

  test('STOP calls off a scheduled text after ten later missed calls', async () => {
    const h = await createHarness({ QUIET_HOURS: '21:00-08:00' });
    const start = Date.parse('2026-12-08T04:00:00Z');
    h.at(new Date(start));
    const first = await texted(h);
    assert.equal((await h.store.getCall(first))?.textStatus, 'scheduled');
    for (let i = 1; i <= 10; i++) {
      h.at(new Date(start + i * 60_000));
      await texted(h);
    }
    const res = await h.inbound('STOP');
    assert.equal(res.status, 200);
    assert.equal(await h.store.isOptedOut(CALLER), true);
    assert.deepEqual(h.sent.cancels, ['msg-1']);
    assert.equal((await h.store.getCall(first))?.textStatus, 'cancelled');
    assert.equal(await h.store.dailyCount('2026-12-07'), 0);
  });

  test('an opt out from STOP is recorded with the keyword source', async () => {
    const h = await createHarness();
    await h.inbound('STOP');
    assert.equal((await h.store.listOptOuts())[0]?.source, 'keyword');
  });

  test('a contact.opt_out event stores an opt out', async () => {
    const h = await createHarness();
    const res = await contactEvent(h, 'contact.opt_out', CALLER);
    assert.equal(res.status, 200);
    assert.equal(await h.store.isOptedOut(CALLER), true);
    assert.equal((await h.store.listOptOuts())[0]?.source, 'sent_contact');
  });

  test('a contact.opt_in event clears an opt out', async () => {
    const h = await createHarness();
    await h.store.setOptOut(CALLER, 'keyword', new Date());
    await contactEvent(h, 'contact.opt_in', CALLER);
    assert.equal(await h.store.isOptedOut(CALLER), false);
  });

  test('a contact event with a bad number is ignored', async () => {
    const h = await createHarness();
    const res = await contactEvent(h, 'contact.opt_out', 'nobody');
    assert.equal(res.status, 200);
    assert.deepEqual(await h.store.listOptOuts(), []);
  });

  test('a contact event of another kind changes nothing', async () => {
    const h = await createHarness();
    await h.store.setOptOut(CALLER, 'keyword', new Date());
    await contactEvent(h, 'contact.updated', CALLER);
    assert.equal(await h.store.isOptedOut(CALLER), true);
  });

  test('a keyword never opens an item that needs handling', async () => {
    const h = await createHarness();
    await texted(h);
    await h.inbound('STOP');
    await h.inbound('HELP');
    assert.equal((await replies(h)).filter((item) => item.status === 'open').length, 0);
  });
});

describe('classifyReply', () => {
  test('a null text is an ordinary message', () => {
    assert.equal(classifyReply(null), 'message');
  });

  test('punctuation around a keyword is ignored', () => {
    assert.equal(classifyReply('"STOP!"'), 'opt_out');
  });

  test('a keyword inside a sentence is not a keyword', () => {
    assert.equal(classifyReply('I want to stop'), 'message');
  });
});

describe('front desk handling', () => {
  const env = { ADMIN_PASSWORD: 'maple-street-desk' };

  async function openItem(h: Harness) {
    await texted(h);
    await h.inbound('Can you call me back?');
    const [item] = await replies(h);
    assert.ok(item);
    return item;
  }

  test('marking an item handled stores the time and the new status', async () => {
    const h = await createHarness(env);
    const item = await openItem(h);
    const cookie = await h.login();
    const res = await h.admin(`/api/admin/replies/${item.id}/handled`, cookie, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'handled');
    assert.ok(res.body.handledAt);
    assert.equal((await h.store.getReply(item.id))?.status, 'handled');
  });

  test('reopening a handled item clears the handled time', async () => {
    const h = await createHarness(env);
    const item = await openItem(h);
    const cookie = await h.login();
    await h.admin(`/api/admin/replies/${item.id}/handled`, cookie, { method: 'POST' });
    const res = await h.admin(`/api/admin/replies/${item.id}/reopen`, cookie, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'open');
    assert.equal(res.body.handledAt, null);
  });

  test('marking an item handled twice keeps it handled', async () => {
    const h = await createHarness(env);
    const item = await openItem(h);
    const cookie = await h.login();
    await h.admin(`/api/admin/replies/${item.id}/handled`, cookie, { method: 'POST' });
    const again = await h.admin(`/api/admin/replies/${item.id}/handled`, cookie, { method: 'POST' });
    assert.equal(again.status, 200);
    assert.equal(again.body.status, 'handled');
  });

  test('a keyword item cannot be marked handled', async () => {
    const h = await createHarness(env);
    await texted(h);
    await h.inbound('STOP');
    const [item] = await replies(h);
    const cookie = await h.login();
    const res = await h.admin(`/api/admin/replies/${item?.id}/handled`, cookie, { method: 'POST' });
    assert.equal(res.status, 400);
    assert.equal((await h.store.getReply(item?.id as string))?.status, 'flagged');
  });

  test('a keyword item cannot be reopened', async () => {
    const h = await createHarness(env);
    await texted(h);
    await h.inbound('HELP');
    const [item] = await replies(h);
    const cookie = await h.login();
    const res = await h.admin(`/api/admin/replies/${item?.id}/reopen`, cookie, { method: 'POST' });
    assert.equal(res.status, 400);
  });

  test('an unknown item id answers 404', async () => {
    const h = await createHarness(env);
    const cookie = await h.login();
    const res = await h.admin('/api/admin/replies/does-not-exist/handled', cookie, { method: 'POST' });
    assert.equal(res.status, 404);
  });

  test('handling an item needs a signed in session', async () => {
    const h = await createHarness(env);
    const item = await openItem(h);
    const res = await h.admin(`/api/admin/replies/${item.id}/handled`, '', { method: 'POST' });
    assert.equal(res.status, 401);
    assert.equal((await h.store.getReply(item.id))?.status, 'open');
  });

  test('a second reply after the first was handled opens a new item', async () => {
    const h = await createHarness(env);
    const item = await openItem(h);
    const cookie = await h.login();
    await h.admin(`/api/admin/replies/${item.id}/handled`, cookie, { method: 'POST' });
    await h.inbound('One more question');
    const items = await replies(h);
    assert.equal(items.length, 2);
    assert.equal(items.filter((entry) => entry.status === 'open').length, 1);
    assert.equal(items.filter((entry) => entry.status === 'handled').length, 1);
  });

  test('the list view masks the number and the detail view shows it', async () => {
    const h = await createHarness(env);
    const item = await openItem(h);
    const cookie = await h.login();
    const list = await h.admin('/api/admin/replies', cookie);
    assert.equal(list.body[0].phone, '+1 *** *** 0142');
    assert.equal(JSON.stringify(list.body).includes('4155550142'), false);
    const detail = await h.admin(`/api/admin/replies/${item.id}`, cookie);
    assert.equal(detail.body.phoneFull, CALLER);
  });

  test('the summary counts open items only', async () => {
    const h = await createHarness(env);
    const item = await openItem(h);
    await h.inbound('STOP');
    const cookie = await h.login();
    assert.equal((await h.admin('/api/admin/summary', cookie)).body.repliesOpen, 1);
    await h.admin(`/api/admin/replies/${item.id}/handled`, cookie, { method: 'POST' });
    assert.equal((await h.admin('/api/admin/summary', cookie)).body.repliesOpen, 0);
  });

  test('open mode lets the front desk handle items without a password', async () => {
    const h = await createHarness();
    const item = await openItem(h);
    const res = await h.call('POST', `/api/admin/replies/${item.id}/handled`);
    assert.equal(res.status, 200);
  });
});
