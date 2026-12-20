import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { startupWarnings } from '../src/bootstrap';
import { ConfigError, loadConfig } from '../src/config';
import { baseEnv, FRONT_DESK, VOICE_NUMBER } from './helpers';

/** The environment of a working setup, with some variables changed and some removed. */
const envWith = (overrides: Record<string, string | undefined> = {}) => {
  const env: NodeJS.ProcessEnv = baseEnv();
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
};

const problems = (overrides: Record<string, string | undefined>): string[] => {
  try {
    loadConfig(envWith(overrides));
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
};

const only = (overrides: Record<string, string | undefined>): string => {
  const found = problems(overrides);
  assert.equal(found.length, 1, `expected one problem, got ${JSON.stringify(found)}`);
  return found[0] as string;
};

const load = (overrides: Record<string, string | undefined> = {}) => loadConfig(envWith(overrides));

describe('required settings', () => {
  test('a complete environment loads without problems', () => {
    assert.deepEqual(problems({}), []);
  });

  test('a missing API key is reported with where to create one', () => {
    assert.equal(only({ SENT_DM_API_KEY: undefined }), 'SENT_DM_API_KEY is not set. Create a key at https://app.sent.dm/dashboard/api-keys');
  });

  test('a blank API key counts as missing', () => {
    assert.match(only({ SENT_DM_API_KEY: '   ' }), /^SENT_DM_API_KEY is not set/);
  });

  test('a missing business name is reported with an example', () => {
    assert.equal(only({ BUSINESS_NAME: undefined }), 'BUSINESS_NAME is not set. It appears in the text and in the spoken message, for example "Maple Street Dental"');
  });

  test('a missing voice number is reported with the format', () => {
    assert.equal(only({ VOICE_NUMBER: undefined }), 'VOICE_NUMBER is not set. It is the Sent number that takes the calls, in international format such as +14155550100');
  });

  test('every missing required setting is listed together', () => {
    const found = problems({ SENT_DM_API_KEY: undefined, BUSINESS_NAME: undefined, VOICE_NUMBER: undefined });
    assert.equal(found.length, 3);
  });

  test('the error message joins the problems on separate lines', () => {
    try {
      loadConfig({} as NodeJS.ProcessEnv);
      assert.fail('the configuration should be refused');
    } catch (err) {
      assert.ok(err instanceof ConfigError);
      assert.equal(err.message, err.problems.join('\n'));
    }
  });
});

describe('phone numbers', () => {
  test('a malformed voice number is reported with the value', () => {
    assert.equal(only({ VOICE_NUMBER: 'call me' }), 'VOICE_NUMBER must be a phone number in international format such as +14155550100, got "call me"');
  });

  test('a ten digit voice number gets the default country code', () => {
    assert.equal(load({ VOICE_NUMBER: '(415) 555-0100' }).voiceNumber, VOICE_NUMBER);
  });

  test('a voice number that is too short is refused', () => {
    assert.match(only({ VOICE_NUMBER: '+1415' }), /^VOICE_NUMBER must be a phone number/);
  });

  test('FORWARD_TO may be left out', () => {
    assert.equal(load({ FORWARD_TO: undefined }).forwardTo, null);
  });

  test('a malformed FORWARD_TO is reported with the value', () => {
    assert.equal(only({ FORWARD_TO: '12' }), 'FORWARD_TO must be a phone number in international format such as +14155550100, got "12"');
  });

  test('FORWARD_TO equal to VOICE_NUMBER is refused because the call would ring itself', () => {
    assert.equal(only({ FORWARD_TO: VOICE_NUMBER }), 'FORWARD_TO must be a different number from VOICE_NUMBER, otherwise the call would ring itself');
  });

  test('FORWARD_TO written in another style is compared after normalizing', () => {
    assert.match(only({ FORWARD_TO: '415-555-0100' }), /must be a different number/);
  });

  test('DEFAULT_COUNTRY_CODE changes how short numbers are read', () => {
    assert.equal(load({ DEFAULT_COUNTRY_CODE: '+44', VOICE_NUMBER: '+442079460123', FORWARD_TO: '+447700900456' }).defaultCountryCode, '+44');
  });

  test('a country code without a plus sign is refused', () => {
    assert.equal(only({ DEFAULT_COUNTRY_CODE: 'US' }), 'DEFAULT_COUNTRY_CODE must look like +1 or +44, got "US"');
  });

  test('ownNumbers lists the voice number, the forward number and the extra numbers without repeats', () => {
    const config = load({ OWN_NUMBERS: `${FRONT_DESK}, +14155550122,+14155550122, ${VOICE_NUMBER}` });
    assert.deepEqual(config.ownNumbers, [VOICE_NUMBER, FRONT_DESK, '+14155550122']);
  });

  test('ownNumbers has only the voice number when nothing else is set', () => {
    assert.deepEqual(load({ FORWARD_TO: undefined }).ownNumbers, [VOICE_NUMBER]);
  });

  test('a malformed entry in OWN_NUMBERS is reported under that name', () => {
    assert.equal(only({ OWN_NUMBERS: '+14155550122, nope' }), 'OWN_NUMBERS must be a phone number in international format such as +14155550100, got "nope"');
  });
});

describe('numeric settings', () => {
  test('the defaults are 20 seconds of ringing, 1 second answered, 12 hours and 200 texts', () => {
    const config = load();
    assert.equal(config.ringSeconds, 20);
    assert.equal(config.answeredMinSeconds, 1);
    assert.equal(config.textWindowHours, 12);
    assert.equal(config.dailyTextCap, 200);
    assert.equal(config.port, 3000);
  });

  test('RING_SECONDS accepts the lowest and highest value', () => {
    assert.equal(load({ RING_SECONDS: '5' }).ringSeconds, 5);
    assert.equal(load({ RING_SECONDS: '60' }).ringSeconds, 60);
  });

  for (const bad of ['4', '61', 'abc', '20.5', '-1']) {
    test(`RING_SECONDS "${bad}" is refused with the range and its meaning`, () => {
      assert.equal(only({ RING_SECONDS: bad }), `RING_SECONDS must be a whole number between 5 and 60 (how long the phone rings before the call counts as missed), got "${bad}"`);
    });
  }

  test('ANSWERED_MIN_SECONDS accepts zero and 600', () => {
    assert.equal(load({ ANSWERED_MIN_SECONDS: '0' }).answeredMinSeconds, 0);
    assert.equal(load({ ANSWERED_MIN_SECONDS: '600' }).answeredMinSeconds, 600);
  });

  for (const bad of ['-1', '601', 'many']) {
    test(`ANSWERED_MIN_SECONDS "${bad}" is refused`, () => {
      assert.equal(only({ ANSWERED_MIN_SECONDS: bad }), `ANSWERED_MIN_SECONDS must be a whole number between 0 and 600 (a call that connected for fewer seconds counts as missed), got "${bad}"`);
    });
  }

  test('TEXT_WINDOW_HOURS accepts fractions between 0.05 and 720', () => {
    assert.equal(load({ TEXT_WINDOW_HOURS: '0.05' }).textWindowHours, 0.05);
    assert.equal(load({ TEXT_WINDOW_HOURS: '720' }).textWindowHours, 720);
    assert.equal(load({ TEXT_WINDOW_HOURS: '1.5' }).textWindowHours, 1.5);
  });

  for (const bad of ['0.01', '721', '0', 'half a day']) {
    test(`TEXT_WINDOW_HOURS "${bad}" is refused`, () => {
      assert.equal(only({ TEXT_WINDOW_HOURS: bad }), `TEXT_WINDOW_HOURS must be a number of hours between 0.05 and 720, got "${bad}"`);
    });
  }

  test('DAILY_TEXT_CAP accepts 1 and 100000', () => {
    assert.equal(load({ DAILY_TEXT_CAP: '1' }).dailyTextCap, 1);
    assert.equal(load({ DAILY_TEXT_CAP: '100000' }).dailyTextCap, 100_000);
  });

  for (const bad of ['0', '100001', '2.5', 'lots']) {
    test(`DAILY_TEXT_CAP "${bad}" is refused`, () => {
      assert.equal(only({ DAILY_TEXT_CAP: bad }), `DAILY_TEXT_CAP must be a whole number between 1 and 100000 (the most text-backs sent per business day), got "${bad}"`);
    });
  }

  test('PORT accepts a number in range and refuses others', () => {
    assert.equal(load({ PORT: '8080' }).port, 8080);
    assert.equal(only({ PORT: '70000' }), 'PORT must be a number between 1 and 65535, got "70000"');
    assert.equal(only({ PORT: '0' }), 'PORT must be a number between 1 and 65535, got "0"');
    assert.equal(only({ PORT: 'web' }), 'PORT must be a number between 1 and 65535, got "web"');
  });
});

describe('business hours, closed dates and quiet hours', () => {
  test('without BUSINESS_HOURS the business is always open', () => {
    const config = load({ BUSINESS_HOURS: undefined });
    assert.equal(config.schedule.windows, null);
    assert.equal(config.businessHoursText, '');
  });

  test('a valid BUSINESS_HOURS value is parsed into windows per weekday', () => {
    const windows = load({ BUSINESS_HOURS: 'mon-fri 09:00-17:00; sat 09:00-13:00' }).schedule.windows;
    assert.deepEqual(windows?.[0], [[540, 1020]]);
    assert.deepEqual(windows?.[5], [[540, 780]]);
    assert.equal(windows?.[6], undefined);
  });

  test('BUSINESS_HOURS without a time range is reported with the hint', () => {
    assert.equal(only({ BUSINESS_HOURS: 'mon-fri 9' }), 'BUSINESS_HOURS: "mon-fri 9" is not an hours entry. Write it as mon-fri 09:00-17:00.');
  });

  test('BUSINESS_HOURS that cross midnight are accepted', () => {
    const windows = load({ BUSINESS_HOURS: 'mon-fri 17:00-09:00' }).schedule.windows;
    assert.deepEqual(windows?.[0], [[1020, 1440]]);
    assert.deepEqual(windows?.[5], [[0, 540, true]]);
  });

  test('BUSINESS_HOURS that open and close at the same time are reported', () => {
    assert.equal(
      only({ BUSINESS_HOURS: 'mon-fri 09:00-09:00' }),
      'BUSINESS_HOURS: "mon-fri 09:00-09:00" opens and closes at the same time. Write a range such as mon-fri 09:00-17:00, or fri 18:00-02:00 for hours past midnight.',
    );
  });

  test('BUSINESS_HOURS with an unknown day is reported', () => {
    assert.equal(only({ BUSINESS_HOURS: 'someday 09:00-17:00' }), 'BUSINESS_HOURS: "someday" is not a day. Use mon, tue, wed, thu, fri, sat or sun.');
  });

  test('BUSINESS_HOURS with a time past 23:59 is reported', () => {
    assert.equal(only({ BUSINESS_HOURS: 'mon 09:00-25:00' }), 'BUSINESS_HOURS: "25:00" is not a time of day. Use 00:00 to 23:59.');
  });

  test('BUSINESS_HOURS with a time that is not a clock time is reported', () => {
    assert.equal(only({ BUSINESS_HOURS: 'mon 9am-5pm' }), 'BUSINESS_HOURS: "9am" is not a time. Write times as 09:00 or 17:30.');
  });

  test('BUSINESS_HOURS with a backwards day range is reported', () => {
    assert.equal(only({ BUSINESS_HOURS: 'fri-mon 09:00-17:00' }), 'BUSINESS_HOURS: The range "fri-mon" runs backwards. Write it in week order, such as mon-fri.');
  });

  test('BUSINESS_HOURS with overlapping windows is reported', () => {
    assert.equal(only({ BUSINESS_HOURS: 'mon 09:00-12:00; mon 11:00-13:00' }), 'BUSINESS_HOURS: The hours for monday overlap.');
  });

  test('BUSINESS_HOURS with only separators is reported as empty', () => {
    assert.match(only({ BUSINESS_HOURS: ' ; ' }), /^BUSINESS_HOURS: Business hours are empty\./);
  });

  test('CLOSED_DATES are split on commas and trimmed', () => {
    assert.deepEqual(load({ CLOSED_DATES: '2026-12-25, 2027-01-01' }).schedule.closedDates, ['2026-12-25', '2027-01-01']);
  });

  test('CLOSED_DATES with an impossible date is reported', () => {
    assert.equal(only({ CLOSED_DATES: '2026-12-25, 2026-02-30' }), 'CLOSED_DATES: "2026-02-30" is not a date. Write closed dates as 2026-12-25, separated by commas.');
  });

  test('CLOSED_DATES with another date style is reported', () => {
    assert.match(only({ CLOSED_DATES: 'Dec 25' }), /^CLOSED_DATES: "Dec 25" is not a date/);
  });

  test('QUIET_HOURS unset uses 21:00 to 08:00', () => {
    const config = load({ QUIET_HOURS: undefined });
    assert.deepEqual(config.quiet, { start: 1260, end: 480 });
    assert.equal(config.quietHoursText, '21:00-08:00');
  });

  test('QUIET_HOURS set to an empty value turns quiet hours off', () => {
    const config = load({ QUIET_HOURS: '' });
    assert.equal(config.quiet, null);
    assert.equal(config.quietHoursText, '');
  });

  test('QUIET_HOURS with only spaces also turns quiet hours off', () => {
    assert.equal(load({ QUIET_HOURS: '   ' }).quiet, null);
  });

  test('QUIET_HOURS accepts a custom range', () => {
    assert.deepEqual(load({ QUIET_HOURS: '20:30-07:15' }).quiet, { start: 1230, end: 435 });
  });

  test('QUIET_HOURS without a dash is reported', () => {
    assert.equal(only({ QUIET_HOURS: '21:00' }), 'QUIET_HOURS: "21:00" is not a quiet hours range. Write it as 21:00-08:00.');
  });

  test('QUIET_HOURS with three parts is reported', () => {
    assert.equal(only({ QUIET_HOURS: '21:00-08:00-09:00' }), 'QUIET_HOURS: "21:00-08:00-09:00" is not a quiet hours range. Write it as 21:00-08:00.');
  });

  test('QUIET_HOURS with the same start and end is reported', () => {
    assert.equal(only({ QUIET_HOURS: '21:00-21:00' }), 'QUIET_HOURS: Quiet hours start and end at the same time. Leave the setting empty to turn quiet hours off.');
  });

  test('QUIET_HOURS with a time that is not a clock time is reported', () => {
    assert.equal(only({ QUIET_HOURS: '9pm-8am' }), 'QUIET_HOURS: "9pm" is not a time. Write times as 09:00 or 17:30.');
  });
});

describe('links', () => {
  test('BOOKING_LINK is empty by default and kept when valid', () => {
    assert.equal(load().bookingLink, '');
    assert.equal(load({ BOOKING_LINK: 'https://maplestreetdental.test/book' }).bookingLink, 'https://maplestreetdental.test/book');
  });

  for (const name of ['BOOKING_LINK', 'ALERT_WEBHOOK_URL', 'PUBLIC_URL']) {
    for (const bad of ['maplestreetdental.test/book', 'ftp://maplestreetdental.test', 'https://maple street.test']) {
      test(`${name} "${bad}" is refused`, () => {
        assert.equal(only({ [name]: bad }), `${name} must be a web address that starts with http:// or https://`);
      });
    }
  }

  test('ALERT_WEBHOOK_URL is kept when valid', () => {
    assert.equal(load({ ALERT_WEBHOOK_URL: 'https://hooks.maplestreetdental.test/alerts' }).alertWebhookUrl, 'https://hooks.maplestreetdental.test/alerts');
  });

  test('PUBLIC_URL loses its trailing slashes', () => {
    assert.equal(load({ PUBLIC_URL: 'https://calls.maplestreetdental.test/' }).publicUrl, 'https://calls.maplestreetdental.test');
    assert.equal(load({ PUBLIC_URL: 'https://calls.maplestreetdental.test///' }).publicUrl, 'https://calls.maplestreetdental.test');
  });

  test('PUBLIC_URL keeps a path prefix', () => {
    assert.equal(load({ PUBLIC_URL: 'https://maplestreetdental.test/calls/' }).publicUrl, 'https://maplestreetdental.test/calls');
  });

  test('PUBLIC_URL is empty when unset', () => {
    assert.equal(load().publicUrl, '');
  });
});

describe('names and spoken messages', () => {
  test('a business name of 40 characters is accepted', () => {
    assert.equal(load({ BUSINESS_NAME: 'x'.repeat(40) }).businessName.length, 40);
  });

  test('a business name of 41 characters is refused', () => {
    assert.equal(only({ BUSINESS_NAME: 'x'.repeat(41) }), 'BUSINESS_NAME must be 40 characters or fewer so that it fits the text templates');
  });

  test('the default spoken messages use the business name', () => {
    const config = load();
    assert.match(config.afterHoursMessage, /^Thank you for calling Maple Street Dental\. We are closed right now\./);
    assert.match(config.unavailableMessage, /^Thank you for calling Maple Street Dental\. Nobody can take your call right now\./);
  });

  test('a custom spoken message replaces the default', () => {
    assert.equal(load({ AFTER_HOURS_MESSAGE: 'We open at nine.' }).afterHoursMessage, 'We open at nine.');
    assert.equal(load({ UNAVAILABLE_MESSAGE: 'Please hold.' }).unavailableMessage, 'Please hold.');
  });

  test('a spoken message of 500 characters is accepted', () => {
    assert.equal(load({ AFTER_HOURS_MESSAGE: 'a'.repeat(500) }).afterHoursMessage.length, 500);
  });

  test('an after hours message over 500 characters is refused', () => {
    assert.equal(only({ AFTER_HOURS_MESSAGE: 'a'.repeat(501) }), 'AFTER_HOURS_MESSAGE must be 500 characters or fewer so that the caller does not wait through it');
  });

  test('an unavailable message over 500 characters is refused', () => {
    assert.equal(only({ UNAVAILABLE_MESSAGE: 'a'.repeat(501) }), 'UNAVAILABLE_MESSAGE must be 500 characters or fewer so that the caller does not wait through it');
  });

  test('the voice locale defaults to en-US', () => {
    assert.equal(load().voiceLocale, 'en-US');
    assert.equal(load({ VOICE_LOCALE: 'en-GB' }).voiceLocale, 'en-GB');
  });

  test('the template names have defaults and can be changed', () => {
    const config = load();
    assert.equal(config.templateName, 'missed_call_text_back');
    assert.equal(config.templateNoLinkName, 'missed_call_text_back_no_link');
    assert.equal(load({ SENT_TEMPLATE_NAME: 'new_name,old_name' }).templateName, 'new_name,old_name');
  });
});

describe('timezone, database, proxy and other settings', () => {
  test('the timezone defaults to America/New_York', () => {
    assert.equal(load({ BUSINESS_TIMEZONE: undefined }).timezone, 'America/New_York');
  });

  test('a valid timezone is kept and put into the schedule', () => {
    const config = load({ BUSINESS_TIMEZONE: 'Europe/London' });
    assert.equal(config.timezone, 'Europe/London');
    assert.equal(config.schedule.timezone, 'Europe/London');
  });

  test('an unknown timezone is reported with an example', () => {
    assert.equal(only({ BUSINESS_TIMEZONE: 'Mars/Phobos' }), 'BUSINESS_TIMEZONE "Mars/Phobos" is not a valid IANA timezone, for example America/New_York');
  });

  test('without DATABASE_URL the app uses the SQLite path', () => {
    const config = load();
    assert.equal(config.databaseUrl, '');
    assert.equal(config.databasePath, './data/missed-calls.db');
  });

  test('DATABASE_PATH can be changed', () => {
    assert.equal(load({ DATABASE_PATH: '/var/data/calls.db' }).databasePath, '/var/data/calls.db');
  });

  test('DATABASE_URL accepts postgres and postgresql schemes', () => {
    assert.equal(load({ DATABASE_URL: 'postgres://tester@localhost/calls' }).databaseUrl, 'postgres://tester@localhost/calls');
    assert.equal(load({ DATABASE_URL: 'postgresql://tester@localhost/calls' }).databaseUrl, 'postgresql://tester@localhost/calls');
  });

  test('DATABASE_URL with another scheme is refused', () => {
    assert.equal(only({ DATABASE_URL: 'mysql://tester@localhost/calls' }), 'DATABASE_URL must be a Postgres connection string that starts with postgres:// or postgresql://');
  });

  test('POSTGRES_URL is used when DATABASE_URL is not set', () => {
    assert.equal(load({ POSTGRES_URL: 'postgres://tester@localhost/other' }).databaseUrl, 'postgres://tester@localhost/other');
  });

  test('DATABASE_URL wins over POSTGRES_URL', () => {
    assert.equal(load({ DATABASE_URL: 'postgres://tester@localhost/first', POSTGRES_URL: 'postgres://tester@localhost/second' }).databaseUrl, 'postgres://tester@localhost/first');
  });

  const proxies: [string | undefined, boolean | number | string][] = [
    [undefined, false],
    ['', false],
    ['false', false],
    ['true', true],
    ['1', 1],
    ['3', 3],
    ['0', 0],
    ['loopback', 'loopback'],
    ['10.0.0.0/8', '10.0.0.0/8'],
  ];
  for (const [raw, expected] of proxies) {
    test(`TRUST_PROXY ${raw === undefined ? 'unset' : `"${raw}"`} gives ${JSON.stringify(expected)}`, () => {
      assert.equal(load({ TRUST_PROXY: raw }).trustProxy, expected);
    });
  }

  test('sandbox is on only when SENT_SANDBOX is exactly true', () => {
    assert.equal(load().sandbox, false);
    assert.equal(load({ SENT_SANDBOX: 'true' }).sandbox, true);
    assert.equal(load({ SENT_SANDBOX: 'TRUE' }).sandbox, false);
    assert.equal(load({ SENT_SANDBOX: '1' }).sandbox, false);
  });

  test('the admin password is kept exactly as written', () => {
    assert.equal(load({ ADMIN_PASSWORD: ' spaced pass ' }).adminPassword, ' spaced pass ');
    assert.equal(load({ ADMIN_PASSWORD: undefined }).adminPassword, '');
  });

  test('the secrets are trimmed', () => {
    const config = load({ SENT_DM_WEBHOOK_SECRET: '  whsec_abc  ', SENT_VOICE_CALLBACK_SECRET: ' whsec_def ' });
    assert.equal(config.webhookSecret, 'whsec_abc');
    assert.equal(config.callbackSecret, 'whsec_def');
  });
});

describe('startupWarnings', () => {
  const warnings = (overrides: Record<string, string | undefined>) => startupWarnings(load(overrides));

  test('a complete setup with a strong password has no warnings', () => {
    assert.deepEqual(warnings({ ADMIN_PASSWORD: 'a long enough password' }), []);
  });

  test('a missing admin password is warned about', () => {
    assert.deepEqual(warnings({}), ['ADMIN_PASSWORD is not set, so /admin is open to anyone who can reach this server.']);
  });

  test('a short admin password is warned about', () => {
    assert.deepEqual(warnings({ ADMIN_PASSWORD: 'short' }), ['ADMIN_PASSWORD is shorter than 8 characters. Use a longer password before you deploy.']);
  });

  test('an admin password of exactly 8 characters is accepted', () => {
    assert.deepEqual(warnings({ ADMIN_PASSWORD: '12345678' }), []);
  });

  test('a missing callback secret is warned about', () => {
    assert.deepEqual(warnings({ ADMIN_PASSWORD: 'a long enough password', SENT_VOICE_CALLBACK_SECRET: undefined }), [
      'SENT_VOICE_CALLBACK_SECRET is not set, so every call question is refused. Run npm run setup:number to turn calls on for the number and get the secret.',
    ]);
  });

  test('a missing webhook secret is warned about', () => {
    assert.deepEqual(warnings({ ADMIN_PASSWORD: 'a long enough password', SENT_DM_WEBHOOK_SECRET: undefined }), [
      'SENT_DM_WEBHOOK_SECRET is not set, so webhooks are refused. The app still finds missed calls by asking Sent, but replies and delivery updates will not arrive until you run npm run setup:webhook.',
    ]);
  });

  test('a missing FORWARD_TO is warned about', () => {
    assert.deepEqual(warnings({ ADMIN_PASSWORD: 'a long enough password', FORWARD_TO: undefined }), ['FORWARD_TO is not set, so no phone rings. Every call hears the unavailable message and the caller gets a text.']);
  });

  test('several problems give several warnings in a fixed order', () => {
    const found = warnings({ SENT_VOICE_CALLBACK_SECRET: undefined, SENT_DM_WEBHOOK_SECRET: undefined, FORWARD_TO: undefined });
    assert.equal(found.length, 4);
    assert.match(found[0] as string, /^SENT_VOICE_CALLBACK_SECRET/);
    assert.match(found[1] as string, /^SENT_DM_WEBHOOK_SECRET/);
    assert.match(found[2] as string, /^FORWARD_TO/);
    assert.match(found[3] as string, /^ADMIN_PASSWORD/);
  });
});

describe('serverless settings', () => {
  const POSTGRES = 'postgres://tester@localhost/calls';
  const SECRET = 'Zk3pQ9vLm2XcT7bRw5HnY8dA';
  const vercel = (overrides: Record<string, string | undefined> = {}) => ({ VERCEL: '1', DATABASE_URL: POSTGRES, CRON_SECRET: SECRET, ...overrides });

  test('a Vercel setup with Postgres and a cron secret loads and is marked serverless', () => {
    assert.deepEqual(problems(vercel()), []);
    const config = load(vercel());
    assert.equal(config.serverless, true);
    assert.equal(config.cronSecret, SECRET);
    assert.equal(config.databaseUrl, POSTGRES);
  });

  test('outside Vercel the app is always on and needs neither Postgres nor a cron secret', () => {
    const config = load();
    assert.equal(config.serverless, false);
    assert.equal(config.cronSecret, '');
    assert.deepEqual(problems({}), []);
  });

  test('on Vercel a missing database is one plain problem that says where to add it', () => {
    const found = problems(vercel({ DATABASE_URL: undefined }));
    assert.equal(found.length, 1);
    assert.match(found[0] as string, /^No Postgres database is set\. Vercel keeps no files between requests/);
    assert.match(found[0] as string, /Storage tab/);
    assert.match(found[0] as string, /POSTGRES_URL/);
  });

  test('on Vercel a SQLite path is not enough', () => {
    assert.match(only(vercel({ DATABASE_URL: undefined, DATABASE_PATH: '/tmp/calls.db' })), /^No Postgres database is set/);
  });

  test('POSTGRES_URL fills in for DATABASE_URL on Vercel', () => {
    const config = load(vercel({ DATABASE_URL: undefined, POSTGRES_URL: 'postgres://tester@localhost/pooled' }));
    assert.equal(config.databaseUrl, 'postgres://tester@localhost/pooled');
  });

  test('POSTGRES_URL_NON_POOLING is the last fallback', () => {
    const only_non_pooling = load(vercel({ DATABASE_URL: undefined, POSTGRES_URL_NON_POOLING: 'postgres://tester@localhost/direct' }));
    assert.equal(only_non_pooling.databaseUrl, 'postgres://tester@localhost/direct');
    const both = load(vercel({ DATABASE_URL: undefined, POSTGRES_URL: 'postgres://tester@localhost/pooled', POSTGRES_URL_NON_POOLING: 'postgres://tester@localhost/direct' }));
    assert.equal(both.databaseUrl, 'postgres://tester@localhost/pooled');
    const all = load(vercel({ POSTGRES_URL: 'postgres://tester@localhost/pooled', POSTGRES_URL_NON_POOLING: 'postgres://tester@localhost/direct' }));
    assert.equal(all.databaseUrl, POSTGRES);
  });

  test('the fallback works outside Vercel too', () => {
    assert.equal(load({ POSTGRES_URL_NON_POOLING: 'postgres://tester@localhost/direct' }).databaseUrl, 'postgres://tester@localhost/direct');
  });

  test('a database URL that is not Postgres names the variable that holds it', () => {
    assert.equal(only({ POSTGRES_URL: 'mysql://tester@localhost/calls' }), 'POSTGRES_URL must be a Postgres connection string that starts with postgres:// or postgresql://');
    assert.equal(only({ POSTGRES_URL_NON_POOLING: 'https://example.org' }), 'POSTGRES_URL_NON_POOLING must be a Postgres connection string that starts with postgres:// or postgresql://');
  });

  test('on Vercel a missing cron secret is a problem that says what the secret does', () => {
    const found = problems(vercel({ CRON_SECRET: undefined }));
    assert.equal(found.length, 1);
    assert.match(found[0] as string, /^CRON_SECRET is not set\./);
    assert.match(found[0] as string, /\/api\/cron\/tick/);
  });

  test('a blank cron secret counts as missing on Vercel', () => {
    assert.match(only(vercel({ CRON_SECRET: '' })), /^CRON_SECRET is not set/);
  });

  test('every Vercel problem is listed together', () => {
    assert.equal(problems({ VERCEL: '1' }).length, 2);
  });

  test('a cron secret that is too short is refused wherever it is set', () => {
    const message = /^CRON_SECRET must be at least 16 characters long/;
    assert.match(only(vercel({ CRON_SECRET: 'short' })), message);
    assert.match(only({ CRON_SECRET: 'short' }), message);
  });

  test('a cron secret with a space or a line break is refused, because Vercel sends it in a header', () => {
    assert.match(only(vercel({ CRON_SECRET: `${SECRET} ` })), /^CRON_SECRET must be/);
    assert.match(only(vercel({ CRON_SECRET: ` ${SECRET}` })), /^CRON_SECRET must be/);
    assert.match(only(vercel({ CRON_SECRET: `${SECRET}\n` })), /^CRON_SECRET must be/);
    assert.match(only(vercel({ CRON_SECRET: 'abcdefgh ijklmnopqrst' })), /^CRON_SECRET must be/);
  });

  test('a cron secret with symbols is accepted', () => {
    assert.deepEqual(problems(vercel({ CRON_SECRET: 'a1!b2@c3#d4$e5%f6^' })), []);
  });

  test('PUBLIC_URL, the admin password and the Sent key are read as before on Vercel', () => {
    const config = load(vercel({ PUBLIC_URL: 'https://calls.maple-street-dental.example/', ADMIN_PASSWORD: 'a long enough password' }));
    assert.equal(config.publicUrl, 'https://calls.maple-street-dental.example');
    assert.equal(config.adminPassword, 'a long enough password');
    assert.match(only(vercel({ SENT_DM_API_KEY: undefined })), /^SENT_DM_API_KEY is not set/);
  });
});
