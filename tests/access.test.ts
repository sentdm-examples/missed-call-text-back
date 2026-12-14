import assert from 'node:assert/strict';
import { createHmac, scryptSync } from 'node:crypto';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import { createHarness, type Harness, quietConsole } from './helpers';

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

const PASSWORD = 'correct horse battery';
const ADMIN_PATHS: [string, string][] = [
  ['GET', '/api/admin/summary'],
  ['GET', '/api/admin/settings'],
  ['GET', '/api/admin/readiness'],
  ['GET', '/api/admin/calls'],
  ['GET', '/api/admin/calls/call_aaaa0000-0000-4000-8000-000000000001'],
  ['GET', '/api/admin/replies'],
  ['GET', '/api/admin/calls.csv'],
  ['GET', '/api/admin/replies.csv'],
  ['GET', '/api/admin/replies/some-reply'],
  ['POST', '/api/admin/replies/some-reply/handled'],
  ['POST', '/api/admin/replies/some-reply/reopen'],
  ['GET', '/api/admin/unknown'],
];

const login = async (h: Harness, password: string, headers: Record<string, string> = {}) => {
  const res = await h.call('POST', '/api/admin/login', { password }, headers);
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  return { ...res, cookie };
};

const sessionCookie = (password: string, expires: number) => `admin_session=${expires}.${createHmac('sha256', scryptSync(password, 'admin-session-key', 32)).update(`admin-session:${expires}`).digest('base64url')}`;
const listWith = (h: Harness, cookie: string) => h.call('GET', '/api/admin/calls', undefined, { cookie });

describe('admin auth with a password', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness({ ADMIN_PASSWORD: PASSWORD });
  });

  test('every admin endpoint returns 401 without a cookie', async () => {
    for (const [method, path] of ADMIN_PATHS) {
      const res = await h.call(method, path, method === 'POST' ? {} : undefined);
      assert.equal(res.status, 401, `${method} ${path}`);
    }
  });

  test('the 401 answer names the problem and nothing else', async () => {
    const res = await h.call('GET', '/api/admin/calls');
    assert.deepEqual(res.body, { error: 'Sign in required.' });
  });

  test('the login route is not an admin read with a different method', async () => {
    assert.equal((await h.call('GET', '/api/admin/login')).status, 401);
  });

  test('the session endpoint reports that a password is required', async () => {
    const res = await h.call('GET', '/api/admin/session');
    assert.deepEqual(res.body, { required: true, signedIn: false });
  });

  test('a wrong password is refused and sets no cookie', async () => {
    const res = await login(h, 'wrong');
    assert.equal(res.status, 401);
    assert.equal(res.cookie, undefined);
    assert.deepEqual(res.body, { error: 'That password is not right.' });
  });

  test('passwords that are nearly right are refused', async () => {
    const near = [`${PASSWORD} `, ` ${PASSWORD}`, PASSWORD.slice(0, -1), `${PASSWORD}x`, PASSWORD.toUpperCase(), PASSWORD.replace('horse', 'Horse')];
    for (const password of near) assert.equal((await login(h, password, { 'x-forwarded-for': `203.0.113.${near.indexOf(password) + 100}` })).status, 401, JSON.stringify(password));
  });

  test('an empty, missing or non-text password is refused', async () => {
    assert.equal((await login(h, '')).status, 401);
    assert.equal((await h.call('POST', '/api/admin/login', { password: 123 })).status, 401);
    assert.equal((await h.call('POST', '/api/admin/login', {})).status, 401);
    assert.equal((await h.call('POST', '/api/admin/login', { password: null })).status, 401);
    assert.equal((await h.call('POST', '/api/admin/login', { password: [PASSWORD] })).status, 401);
  });

  test('a login body that is not JSON gives 400', async () => {
    assert.equal((await h.call('POST', '/api/admin/login', '{not json')).status, 400);
  });

  test('the correct password signs in and sets an HttpOnly cookie for twelve hours', async () => {
    const res = await login(h, PASSWORD);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true });
    assert.ok(res.cookie?.startsWith('admin_session='));
    const header = res.headers.get('set-cookie') ?? '';
    assert.match(header, /HttpOnly/);
    assert.match(header, /SameSite=Lax/);
    assert.match(header, /Path=\//);
    assert.match(header, /Max-Age=43200/);
  });

  test('the cookie opens the admin endpoints and the session endpoint', async () => {
    const { cookie } = await login(h, PASSWORD);
    assert.equal((await listWith(h, cookie as string)).status, 200);
    assert.deepEqual((await h.call('GET', '/api/admin/session', undefined, { cookie: cookie as string })).body, { required: true, signedIn: true });
  });

  test('the cookie is found among other cookies', async () => {
    const { cookie } = await login(h, PASSWORD);
    assert.equal((await listWith(h, `theme=dark; ${cookie}; other=1`)).status, 200);
  });

  test('a forged or tampered cookie is refused', async () => {
    const good = (await login(h, PASSWORD)).cookie as string;
    const [name, value] = good.split('=') as [string, string];
    const [expires, signature] = value.split('.') as [string, string];
    const forged = [
      `${name}=${Date.now() + 100_000}.${signature}`,
      `${name}=${expires}.`,
      `${name}=${expires}`,
      `${name}=.${signature}`,
      `${name}=${expires}.${signature.slice(0, -2)}AA`,
      `${name}=${expires}.${signature}x`,
      `${name}=1.${signature}`,
      `${name}=garbage`,
      `${name}=`,
      'other=value',
    ];
    for (const cookie of forged) assert.equal((await listWith(h, cookie)).status, 401, cookie);
  });

  test('a cookie signed with the right password and a future time is accepted', async () => {
    assert.equal((await listWith(h, sessionCookie(PASSWORD, Date.now() + 60_000))).status, 200);
  });

  test('a cookie that was signed correctly but has expired is refused', async () => {
    assert.equal((await listWith(h, sessionCookie(PASSWORD, Date.now() - 1))).status, 401);
  });

  test('a cookie signed with another password is refused', async () => {
    assert.equal((await listWith(h, sessionCookie('a different password', Date.now() + 60_000))).status, 401);
  });

  test('a cookie from another app instance with another password is refused', async () => {
    const other = await createHarness({ ADMIN_PASSWORD: 'a different password' });
    const { cookie } = await login(other, 'a different password');
    assert.equal((await listWith(h, cookie as string)).status, 401);
  });

  test('a cookie stays valid until twelve hours have passed', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      const { cookie } = await login(h, PASSWORD);
      mock.timers.tick(12 * 3_600_000 - 1000);
      assert.equal((await listWith(h, cookie as string)).status, 200);
      mock.timers.tick(2000);
      assert.equal((await listWith(h, cookie as string)).status, 401);
    } finally {
      mock.timers.reset();
    }
  });
});

describe('cookie flags', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness({ ADMIN_PASSWORD: PASSWORD });
  });

  test('the cookie has no Secure flag over plain http', async () => {
    assert.doesNotMatch((await login(h, PASSWORD)).headers.get('set-cookie') ?? '', /Secure/);
  });

  test('the cookie is marked Secure when the proxy says the request was https', async () => {
    assert.match((await login(h, PASSWORD, { 'x-forwarded-proto': 'https' })).headers.get('set-cookie') ?? '', /; Secure/);
  });

  test('the first value of a proxy protocol list decides', async () => {
    assert.match((await login(h, PASSWORD, { 'x-forwarded-proto': 'https, http' })).headers.get('set-cookie') ?? '', /; Secure/);
    assert.doesNotMatch((await login(h, PASSWORD, { 'x-forwarded-proto': 'http, https' })).headers.get('set-cookie') ?? '', /Secure/);
  });

  test('a proxy that says http gives no Secure flag', async () => {
    assert.doesNotMatch((await login(h, PASSWORD, { 'x-forwarded-proto': 'http' })).headers.get('set-cookie') ?? '', /Secure/);
  });

  test('a request to an https address gets a Secure cookie', async () => {
    const res = await h.api(new Request('https://calls.maplestreetdental.test/api/admin/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }), headers: { 'content-type': 'application/json' } }));
    assert.match(res.headers.get('set-cookie') ?? '', /; Secure/);
  });

  test('logout expires the cookie and empties its value', async () => {
    const res = await h.call('POST', '/api/admin/logout');
    assert.equal(res.status, 200);
    const header = res.headers.get('set-cookie') ?? '';
    assert.match(header, /^admin_session=;/);
    assert.match(header, /Max-Age=0/);
    assert.match(header, /HttpOnly/);
  });

  test('logout over https keeps the Secure flag so that the browser replaces the cookie', async () => {
    const res = await h.call('POST', '/api/admin/logout', undefined, { 'x-forwarded-proto': 'https' });
    assert.match(res.headers.get('set-cookie') ?? '', /; Secure/);
  });

  test('every auth answer is marked as not cacheable', async () => {
    const res = await login(h, 'wrong');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
});

describe('lockout', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness({ ADMIN_PASSWORD: PASSWORD, TRUST_PROXY: '1' });
  });

  test('five wrong attempts lock the address, even for the right password', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.50' };
    for (let i = 0; i < 5; i++) assert.equal((await login(h, `wrong${i}`, headers)).status, 401);
    const locked = await login(h, PASSWORD, headers);
    assert.equal(locked.status, 429);
    assert.equal(locked.cookie, undefined);
    assert.deepEqual(locked.body, { error: 'Too many attempts. Try again in a few minutes.' });
  });

  test('another address is not locked', async () => {
    for (let i = 0; i < 5; i++) await login(h, 'wrong', { 'x-forwarded-for': '203.0.113.50' });
    assert.equal((await login(h, PASSWORD, { 'x-forwarded-for': '203.0.113.51' })).status, 200);
  });

  test('four wrong attempts do not lock', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.60' };
    for (let i = 0; i < 4; i++) await login(h, 'wrong', headers);
    assert.equal((await login(h, PASSWORD, headers)).status, 200);
  });

  test('a successful login clears the count of failures', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.61' };
    for (let i = 0; i < 4; i++) await login(h, 'wrong', headers);
    await login(h, PASSWORD, headers);
    for (let i = 0; i < 4; i++) await login(h, 'wrong', headers);
    assert.equal((await login(h, PASSWORD, headers)).status, 200);
  });

  test('a locked address cannot sign in while it is locked even with the right password', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.62' };
    for (let i = 0; i < 6; i++) await login(h, 'wrong', headers);
    for (let i = 0; i < 3; i++) assert.equal((await login(h, PASSWORD, headers)).status, 429);
  });

  test('the lock lifts after five minutes', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      const headers = { 'x-forwarded-for': '203.0.113.63' };
      for (let i = 0; i < 5; i++) await login(h, 'wrong', headers);
      mock.timers.tick(5 * 60_000 - 1000);
      assert.equal((await login(h, PASSWORD, headers)).status, 429);
      mock.timers.tick(2000);
      assert.equal((await login(h, PASSWORD, headers)).status, 200);
    } finally {
      mock.timers.reset();
    }
  });

  test('with one trusted proxy the last address in the list is the client', async () => {
    for (let i = 0; i < 5; i++) await login(h, 'wrong', { 'x-forwarded-for': `10.9.9.${i}, 203.0.113.70` });
    assert.equal((await login(h, PASSWORD, { 'x-forwarded-for': '10.1.1.1, 203.0.113.70' })).status, 429);
    assert.equal((await login(h, PASSWORD, { 'x-forwarded-for': '10.1.1.1, 203.0.113.71' })).status, 200);
  });

  test('requests without a forwarded address share one bucket', async () => {
    for (let i = 0; i < 5; i++) await login(h, 'wrong');
    assert.equal((await login(h, PASSWORD)).status, 429);
  });

  test('the real address header is used when there is no forwarded list', async () => {
    for (let i = 0; i < 5; i++) await login(h, 'wrong', { 'x-real-ip': '203.0.113.80' });
    assert.equal((await login(h, PASSWORD, { 'x-real-ip': '203.0.113.80' })).status, 429);
    assert.equal((await login(h, PASSWORD, { 'x-real-ip': '203.0.113.81' })).status, 200);
  });

  test('with TRUST_PROXY set to true the first address in the list is the client', async () => {
    const trusting = await createHarness({ ADMIN_PASSWORD: PASSWORD, TRUST_PROXY: 'true' });
    for (let i = 0; i < 5; i++) await login(trusting, 'wrong', { 'x-forwarded-for': `198.51.100.7, 10.0.0.${i}` });
    assert.equal((await login(trusting, PASSWORD, { 'x-forwarded-for': '198.51.100.7, 10.0.0.99' })).status, 429);
    assert.equal((await login(trusting, PASSWORD, { 'x-forwarded-for': '198.51.100.8, 10.0.0.1' })).status, 200);
  });

  test('with TRUST_PROXY set to 2 the second address from the end is the client', async () => {
    const two = await createHarness({ ADMIN_PASSWORD: PASSWORD, TRUST_PROXY: '2' });
    for (let i = 0; i < 5; i++) await login(two, 'wrong', { 'x-forwarded-for': `9.9.9.9, 198.51.100.9, 10.0.0.${i}` });
    assert.equal((await login(two, PASSWORD, { 'x-forwarded-for': '8.8.8.8, 198.51.100.9, 10.0.0.77' })).status, 429);
    assert.equal((await login(two, PASSWORD, { 'x-forwarded-for': '8.8.8.8, 198.51.100.10, 10.0.0.77' })).status, 200);
  });

  test('a locked login attempt does not extend into other endpoints for a signed in browser', async () => {
    const { cookie } = await login(h, PASSWORD, { 'x-forwarded-for': '203.0.113.90' });
    for (let i = 0; i < 6; i++) await login(h, 'wrong', { 'x-forwarded-for': '203.0.113.91' });
    assert.equal((await listWith(h, cookie as string)).status, 200);
  });
});

describe('admin auth without a password', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });

  test('the session endpoint says that no password is required', async () => {
    assert.deepEqual((await h.call('GET', '/api/admin/session')).body, { required: false, signedIn: true });
  });

  test('the admin read endpoints are open', async () => {
    for (const path of ['/api/admin/summary', '/api/admin/settings', '/api/admin/calls', '/api/admin/replies']) {
      assert.equal((await h.call('GET', path)).status, 200, path);
    }
  });

  test('the admin endpoint for the readiness checks is open', async () => {
    assert.equal((await h.call('GET', '/api/admin/readiness')).status, 200);
  });

  test('admin actions on unknown items reach their handler and answer 404', async () => {
    assert.equal((await h.call('POST', '/api/admin/replies/unknown/handled')).status, 404);
  });

  test('login never succeeds when no password is set', async () => {
    assert.equal((await login(h, '')).status, 401);
    assert.equal((await login(h, 'anything')).status, 401);
  });
});

describe('public endpoints stay open when a password is set', () => {
  test('the health check, the config and the signed routes do not need the cookie', async () => {
    const h = await createHarness({ ADMIN_PASSWORD: PASSWORD });
    assert.deepEqual((await h.call('GET', '/healthz')).body, { ok: true });
    assert.equal((await h.call('GET', '/api/config')).status, 200);
    assert.equal((await h.question()).status, 200);
    assert.equal((await h.webhook({ field: 'call', event: 'call.answered', payload: {} })).status, 200);
  });

  test('an unknown path outside the admin area answers 404 without a cookie', async () => {
    const h = await createHarness({ ADMIN_PASSWORD: PASSWORD });
    assert.equal((await h.call('GET', '/api/unknown')).status, 404);
  });
});
