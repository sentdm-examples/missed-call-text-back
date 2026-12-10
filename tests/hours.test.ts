import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { addDays, insideQuietHours, isOpen, isRealDate, localClock, localDate, parseClosedDates, parseHours, parseQuietHours, quietHoursEnd, type Schedule, zonedTime } from '../src/hours';

const OFFICE = 'mon-fri 09:00-17:00; sat 09:00-13:00';
const schedule = (hours: string | null, timezone = 'America/New_York', closedDates: string[] = []): Schedule => ({ timezone, windows: hours ? parseHours(hours) : null, closedDates });
const open = (iso: string, s: Schedule) => isOpen(new Date(iso), s);

describe('parseHours', () => {
  test('reads the default business hours into minute windows', () => {
    assert.deepEqual(parseHours(OFFICE), { 0: [[540, 1020]], 1: [[540, 1020]], 2: [[540, 1020]], 3: [[540, 1020]], 4: [[540, 1020]], 5: [[540, 780]] });
  });

  test('indexes sunday as 6', () => {
    assert.deepEqual(parseHours('sun 10:00-12:00'), { 6: [[600, 720]] });
  });

  test('reads a comma separated list of days', () => {
    assert.deepEqual(Object.keys(parseHours('mon,wed,fri 09:00-12:00')), ['0', '2', '4']);
  });

  test('reads full day names', () => {
    assert.deepEqual(Object.keys(parseHours('monday-wednesday 09:00-12:00')), ['0', '1', '2']);
  });

  test('ignores letter case in day names', () => {
    assert.deepEqual(Object.keys(parseHours('MON-TUE 09:00-12:00')), ['0', '1']);
  });

  test('accepts a single digit hour', () => {
    assert.deepEqual(parseHours('mon 9:30-17:00'), { 0: [[570, 1020]] });
  });

  test('accepts 24:00 as the end of the day', () => {
    assert.deepEqual(parseHours('sat 18:00-24:00'), { 5: [[1080, 1440]] });
  });

  test('keeps two windows on the same day sorted by start', () => {
    assert.deepEqual(parseHours('mon 13:00-17:00; mon 09:00-12:00'), { 0: [[540, 720], [780, 1020]] });
  });

  test('allows a window that starts when the previous one ends', () => {
    assert.deepEqual(parseHours('mon 09:00-12:00; mon 12:00-17:00'), { 0: [[540, 720], [720, 1020]] });
  });

  test('ignores empty entries between semicolons', () => {
    assert.deepEqual(Object.keys(parseHours(';mon 09:00-12:00;;')), ['0']);
  });

  test('rejects overlapping windows on one day', () => {
    assert.throws(() => parseHours('mon 09:00-13:00; mon 12:00-17:00'), /overlap/);
  });

  test('splits a window that crosses midnight over two days', () => {
    assert.deepEqual(parseHours('fri 18:00-02:00'), { 4: [[1080, 1440]], 5: [[0, 120, true]] });
  });

  test('an overnight window on sunday runs into monday', () => {
    assert.deepEqual(parseHours('sun 22:00-03:00'), { 6: [[1320, 1440]], 0: [[0, 180, true]] });
  });

  test('a window that ends at midnight written as 00:00 stays on its day', () => {
    assert.deepEqual(parseHours('fri 18:00-00:00'), { 4: [[1080, 1440]] });
  });

  test('a day range of overnight windows fills each next morning', () => {
    assert.deepEqual(parseHours('mon-fri 17:00-09:00'), {
      0: [[1020, 1440]],
      1: [[0, 540, true], [1020, 1440]],
      2: [[0, 540, true], [1020, 1440]],
      3: [[0, 540, true], [1020, 1440]],
      4: [[0, 540, true], [1020, 1440]],
      5: [[0, 540, true]],
    });
  });

  test('rejects an overnight window that overlaps the next day', () => {
    assert.throws(() => parseHours('mon 22:00-02:00; tue 01:00-03:00'), /The hours for tuesday overlap/);
  });

  test('accepts an overnight window that ends when the next day opens', () => {
    assert.deepEqual(parseHours('mon 22:00-02:00; tue 02:00-05:00')[1], [[0, 120, true], [120, 300]]);
  });

  test('rejects a window with equal start and end', () => {
    assert.throws(() => parseHours('mon 09:00-09:00'), /opens and closes at the same time/);
    assert.throws(() => parseHours('mon 00:00-00:00'), /opens and closes at the same time/);
  });

  test('rejects a day range that runs backwards', () => {
    assert.throws(() => parseHours('fri-mon 09:00-17:00'), /backwards/);
  });

  test('rejects an unknown day name', () => {
    assert.throws(() => parseHours('funday 09:00-17:00'), /not a day/);
  });

  test('rejects an hour above 23', () => {
    assert.throws(() => parseHours('mon 09:00-25:00'), /not a time of day/);
  });

  test('rejects minutes above 59', () => {
    assert.throws(() => parseHours('mon 09:60-17:00'), /not a time of day/);
  });

  test('rejects a time without a colon', () => {
    assert.throws(() => parseHours('mon 0900-1700'), /not a time/);
  });

  test('rejects an entry with no time range', () => {
    assert.throws(() => parseHours('mon-fri'), /not an hours entry/);
  });

  test('rejects empty text', () => {
    assert.throws(() => parseHours(''), /empty/);
  });

  test('rejects text that is only separators', () => {
    assert.throws(() => parseHours(' ; ; '), /empty/);
  });
});

describe('parseQuietHours', () => {
  test('reads an overnight range', () => {
    assert.deepEqual(parseQuietHours('21:00-08:00'), { start: 1260, end: 480 });
  });

  test('reads a range inside one day', () => {
    assert.deepEqual(parseQuietHours('12:00-14:30'), { start: 720, end: 870 });
  });

  test('accepts a single digit hour', () => {
    assert.deepEqual(parseQuietHours('9:00-17:00'), { start: 540, end: 1020 });
  });

  test('rejects equal start and end', () => {
    assert.throws(() => parseQuietHours('08:00-08:00'), /same time/);
  });

  test('rejects a single time', () => {
    assert.throws(() => parseQuietHours('21:00'), /not a quiet hours range/);
  });

  test('rejects three parts', () => {
    assert.throws(() => parseQuietHours('21:00-23:00-08:00'), /not a quiet hours range/);
  });

  test('rejects a time that is not a clock time', () => {
    assert.throws(() => parseQuietHours('night-morning'), /not a time/);
  });

  test('rejects 24:00 as an end time', () => {
    assert.throws(() => parseQuietHours('21:00-24:00'), /not a time of day/);
  });
});

describe('parseClosedDates', () => {
  test('reads comma separated dates', () => {
    assert.deepEqual(parseClosedDates('2026-12-25, 2027-01-01'), ['2026-12-25', '2027-01-01']);
  });

  test('returns an empty list for empty text', () => {
    assert.deepEqual(parseClosedDates(''), []);
  });

  test('skips empty items', () => {
    assert.deepEqual(parseClosedDates('2026-12-25,,'), ['2026-12-25']);
  });

  test('accepts a leap day in a leap year', () => {
    assert.deepEqual(parseClosedDates('2028-02-29'), ['2028-02-29']);
  });

  test('rejects a leap day in a common year', () => {
    assert.throws(() => parseClosedDates('2026-02-29'), /not a date/);
  });

  test('rejects a day that does not exist', () => {
    assert.throws(() => parseClosedDates('2026-04-31'), /"2026-04-31" is not a date/);
  });

  test('rejects the American date format', () => {
    assert.throws(() => parseClosedDates('12/25/2026'), /not a date/);
  });

  test('names the first bad date among good ones', () => {
    assert.throws(() => parseClosedDates('2026-12-25, 2026-13-01'), /"2026-13-01"/);
  });
});

describe('isRealDate', () => {
  for (const date of ['2026-01-01', '2026-12-31', '2028-02-29', '2000-02-29']) test(`accepts ${date}`, () => assert.equal(isRealDate(date), true));
  for (const date of ['2026-02-29', '2100-02-29', '2026-00-10', '2026-01-00', '2026-1-1', '26-01-01', '2026-01-01T00:00', '', 'today']) {
    test(`rejects "${date}"`, () => assert.equal(isRealDate(date), false));
  }
});

describe('addDays', () => {
  test('adds within a month', () => assert.equal(addDays('2026-06-10', 5), '2026-06-15'));
  test('rolls over a month end', () => assert.equal(addDays('2026-01-31', 1), '2026-02-01'));
  test('rolls over a year end', () => assert.equal(addDays('2026-12-31', 1), '2027-01-01'));
  test('subtracts across a month start', () => assert.equal(addDays('2026-03-01', -1), '2026-02-28'));
  test('handles a leap day', () => assert.equal(addDays('2028-02-28', 1), '2028-02-29'));
  test('adds zero days', () => assert.equal(addDays('2026-06-10', 0), '2026-06-10'));
  test('adds a long span', () => assert.equal(addDays('2026-01-01', 365), '2027-01-01'));
});

describe('localDate and localClock', () => {
  test('gives the previous day for a late evening in New York', () => {
    assert.equal(localDate(new Date('2026-06-01T03:30:00Z'), 'America/New_York'), '2026-05-31');
  });

  test('gives the next day for the same instant in Adelaide', () => {
    assert.equal(localDate(new Date('2026-06-01T20:00:00Z'), 'Australia/Adelaide'), '2026-06-02');
  });

  test('uses the standard offset in winter', () => {
    assert.deepEqual(localClock(new Date('2026-01-12T14:05:00Z'), 'America/New_York'), { date: '2026-01-12', minutes: 9 * 60 + 5, weekday: 0 });
  });

  test('uses the daylight offset in summer', () => {
    assert.deepEqual(localClock(new Date('2026-07-13T13:05:00Z'), 'America/New_York'), { date: '2026-07-13', minutes: 9 * 60 + 5, weekday: 0 });
  });

  test('reports midnight as minute 0, not 1440', () => {
    assert.equal(localClock(new Date('2026-06-02T04:00:00Z'), 'America/New_York').minutes, 0);
  });

  test('reports sunday as weekday 6', () => {
    assert.equal(localClock(new Date('2026-06-07T16:00:00Z'), 'America/New_York').weekday, 6);
  });

  test('handles the half hour offset of Adelaide', () => {
    assert.equal(localClock(new Date('2026-05-31T23:30:00Z'), 'Australia/Adelaide').minutes, 9 * 60);
  });
});

describe('zonedTime', () => {
  test('converts a summer local time in New York', () => {
    assert.equal(zonedTime('2026-07-01', 9, 0, 'America/New_York').toISOString(), '2026-07-01T13:00:00.000Z');
  });

  test('converts a winter local time in New York', () => {
    assert.equal(zonedTime('2026-01-05', 9, 0, 'America/New_York').toISOString(), '2026-01-05T14:00:00.000Z');
  });

  test('converts a time on the spring forward day after the change', () => {
    assert.equal(zonedTime('2026-03-08', 8, 0, 'America/New_York').toISOString(), '2026-03-08T12:00:00.000Z');
  });

  test('converts a time on the spring forward day before the change', () => {
    assert.equal(zonedTime('2026-03-08', 1, 0, 'America/New_York').toISOString(), '2026-03-08T06:00:00.000Z');
  });

  test('converts a time on the fall back day after the change', () => {
    assert.equal(zonedTime('2026-11-01', 8, 0, 'America/New_York').toISOString(), '2026-11-01T13:00:00.000Z');
  });

  test('converts a London summer time', () => {
    assert.equal(zonedTime('2026-07-01', 9, 0, 'Europe/London').toISOString(), '2026-07-01T08:00:00.000Z');
  });

  test('converts a London winter time', () => {
    assert.equal(zonedTime('2026-01-05', 9, 0, 'Europe/London').toISOString(), '2026-01-05T09:00:00.000Z');
  });

  test('converts a time in Adelaide with its half hour offset', () => {
    assert.equal(zonedTime('2026-06-01', 9, 0, 'Australia/Adelaide').toISOString(), '2026-05-31T23:30:00.000Z');
  });

  test('keeps minutes in Adelaide', () => {
    assert.equal(zonedTime('2026-06-01', 9, 45, 'Australia/Adelaide').toISOString(), '2026-06-01T00:15:00.000Z');
  });

  test('round trips through localClock', () => {
    const instant = zonedTime('2026-10-15', 21, 30, 'America/Los_Angeles');
    const clock = localClock(instant, 'America/Los_Angeles');
    assert.equal(clock.date, '2026-10-15');
    assert.equal(clock.minutes, 21 * 60 + 30);
  });

  test('a time that does not exist on the spring forward day still lands within that hour of the real day', () => {
    const instant = zonedTime('2026-03-08', 2, 30, 'America/New_York');
    assert.equal(localDate(instant, 'America/New_York'), '2026-03-08');
  });

  test('a repeated time on the fall back day maps to one of the two real instants', () => {
    const instant = zonedTime('2026-11-01', 1, 30, 'America/New_York').toISOString();
    assert.ok(['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z'].includes(instant), instant);
  });
});

describe('isOpen', () => {
  const ny = schedule(OFFICE);

  test('is open in the first minute of the day', () => assert.equal(open('2026-06-01T13:00:00Z', ny), true));
  test('is closed one minute before opening', () => assert.equal(open('2026-06-01T12:59:00Z', ny), false));
  test('is open in the last minute of the day', () => assert.equal(open('2026-06-01T20:59:00Z', ny), true));
  test('is closed exactly at closing time', () => assert.equal(open('2026-06-01T21:00:00Z', ny), false));
  test('is closed at midnight', () => assert.equal(open('2026-06-01T04:00:00Z', ny), false));
  test('is closed on sunday', () => assert.equal(open('2026-06-07T16:00:00Z', ny), false));
  test('is open on saturday morning', () => assert.equal(open('2026-06-06T14:00:00Z', ny), true));
  test('is open in the last minute of the saturday window', () => assert.equal(open('2026-06-06T16:59:00Z', ny), true));
  test('is closed when the saturday window ends', () => assert.equal(open('2026-06-06T17:00:00Z', ny), false));
  test('is closed on saturday afternoon', () => assert.equal(open('2026-06-06T19:00:00Z', ny), false));
  test('is closed before the saturday window', () => assert.equal(open('2026-06-06T12:59:00Z', ny), false));

  test('a closed weekday is closed all day', () => {
    const noWednesday = schedule('mon,tue,thu,fri 09:00-17:00');
    assert.equal(open('2026-06-03T15:00:00Z', noWednesday), false);
  });

  test('a closed date overrides open hours', () => {
    const holiday = schedule(OFFICE, 'America/New_York', ['2026-06-03']);
    assert.equal(open('2026-06-03T15:00:00Z', holiday), false);
  });

  test('the day before a closed date stays open', () => {
    const holiday = schedule(OFFICE, 'America/New_York', ['2026-06-03']);
    assert.equal(open('2026-06-02T15:00:00Z', holiday), true);
  });

  test('a closed date is read in the business timezone, not UTC', () => {
    const holiday = schedule('mon-sun 00:00-24:00', 'America/New_York', ['2026-06-03']);
    assert.equal(open('2026-06-04T02:00:00Z', holiday), false);
    assert.equal(open('2026-06-04T04:00:00Z', holiday), true);
  });

  test('empty hours mean always open', () => {
    const always = schedule(null);
    assert.equal(open('2026-06-07T07:00:00Z', always), true);
    assert.equal(open('2026-01-01T00:00:00Z', always), true);
  });

  test('empty hours still honor nothing else: closed dates are ignored', () => {
    assert.equal(open('2026-06-03T15:00:00Z', schedule(null, 'America/New_York', ['2026-06-03'])), true);
  });

  test('a split day is closed over lunch', () => {
    const split = schedule('mon 09:00-12:00; mon 13:00-17:00');
    assert.equal(open('2026-06-01T16:30:00Z', split), false);
    assert.equal(open('2026-06-01T17:00:00Z', split), true);
  });

  test('the same instant gives different answers in different business timezones', () => {
    const instant = '2026-06-01T23:30:00Z';
    assert.equal(open(instant, schedule(OFFICE, 'America/New_York')), false);
    assert.equal(open(instant, schedule(OFFICE, 'Australia/Sydney')), true);
  });

  describe('daylight saving in America/New_York', () => {
    test('the monday after spring forward opens at 13:00 UTC', () => {
      assert.equal(open('2026-03-09T12:59:00Z', ny), false);
      assert.equal(open('2026-03-09T13:00:00Z', ny), true);
    });

    test('the monday after spring forward closes at 21:00 UTC', () => {
      assert.equal(open('2026-03-09T20:59:00Z', ny), true);
      assert.equal(open('2026-03-09T21:00:00Z', ny), false);
    });

    test('the friday before spring forward still uses the winter offset', () => {
      assert.equal(open('2026-03-06T13:59:00Z', ny), false);
      assert.equal(open('2026-03-06T14:00:00Z', ny), true);
    });

    test('the monday after fall back opens at 14:00 UTC', () => {
      assert.equal(open('2026-11-02T13:59:00Z', ny), false);
      assert.equal(open('2026-11-02T14:00:00Z', ny), true);
    });

    test('the monday after fall back closes at 22:00 UTC', () => {
      assert.equal(open('2026-11-02T21:59:00Z', ny), true);
      assert.equal(open('2026-11-02T22:00:00Z', ny), false);
    });

    test('a window on the spring forward day skips the missing hour by the wall clock', () => {
      const early = schedule('sun 01:00-04:00');
      assert.equal(open('2026-03-08T05:59:00Z', early), false);
      assert.equal(open('2026-03-08T06:00:00Z', early), true);
      assert.equal(open('2026-03-08T07:00:00Z', early), true);
      assert.equal(open('2026-03-08T08:00:00Z', early), false);
    });

    test('a window on the fall back day is open through both passes of the repeated hour', () => {
      const early = schedule('sun 01:00-02:00');
      assert.equal(open('2026-11-01T05:30:00Z', early), true);
      assert.equal(open('2026-11-01T06:30:00Z', early), true);
      assert.equal(open('2026-11-01T07:00:00Z', early), false);
    });
  });

  describe('daylight saving in Europe/London', () => {
    const london = schedule(OFFICE, 'Europe/London');

    test('a monday in winter opens at 09:00 UTC', () => {
      assert.equal(open('2026-03-23T08:59:00Z', london), false);
      assert.equal(open('2026-03-23T09:00:00Z', london), true);
    });

    test('the monday after the March change opens at 08:00 UTC', () => {
      assert.equal(open('2026-03-30T07:59:00Z', london), false);
      assert.equal(open('2026-03-30T08:00:00Z', london), true);
    });

    test('the monday after the October change opens at 09:00 UTC again', () => {
      assert.equal(open('2026-10-26T08:59:00Z', london), false);
      assert.equal(open('2026-10-26T09:00:00Z', london), true);
    });

    test('the sunday of the March change is closed', () => {
      assert.equal(open('2026-03-29T12:00:00Z', london), false);
    });

    test('the last summer closing time is 16:00 UTC', () => {
      assert.equal(open('2026-10-23T15:59:00Z', london), true);
      assert.equal(open('2026-10-23T16:00:00Z', london), false);
    });
  });

  describe('a half hour offset zone', () => {
    const adelaide = schedule(OFFICE, 'Australia/Adelaide');

    test('opens at 23:30 UTC the day before', () => {
      assert.equal(open('2026-05-31T23:29:00Z', adelaide), false);
      assert.equal(open('2026-05-31T23:30:00Z', adelaide), true);
    });

    test('closes at 07:30 UTC', () => {
      assert.equal(open('2026-06-01T07:29:00Z', adelaide), true);
      assert.equal(open('2026-06-01T07:30:00Z', adelaide), false);
    });

    test('has the same offset in another winter month', () => {
      assert.equal(open('2026-07-05T23:29:00Z', adelaide), false);
      assert.equal(open('2026-07-05T23:30:00Z', adelaide), true);
    });

    test('a window that starts on the half hour opens at 00:00 UTC', () => {
      const half = schedule('mon 09:30-10:30', 'Australia/Adelaide');
      assert.equal(open('2026-05-31T23:59:00Z', half), false);
      assert.equal(open('2026-06-01T00:00:00Z', half), true);
    });

    test('sunday evening UTC is already monday morning there', () => {
      assert.equal(open('2026-05-31T14:29:00Z', schedule('mon 00:00-24:00', 'Australia/Adelaide')), false);
      assert.equal(open('2026-05-31T14:30:00Z', schedule('mon 00:00-24:00', 'Australia/Adelaide')), true);
    });
  });
});

describe('insideQuietHours and quietHoursEnd', () => {
  const overnight = parseQuietHours('21:00-08:00');
  const midday = parseQuietHours('12:00-14:00');
  const tz = 'America/New_York';
  // 2026-06-01 is a monday in daylight time: 04:00 UTC is local midnight.
  const local = (day: number, hhmm: string) => new Date(`2026-06-${String(day).padStart(2, '0')}T${hhmm}:00-04:00`);

  test('an overnight window is quiet at 21:00 exactly', () => assert.equal(insideQuietHours(local(1, '21:00'), tz, overnight), true));
  test('an overnight window is not quiet one minute before it starts', () => assert.equal(insideQuietHours(local(1, '20:59'), tz, overnight), false));
  test('an overnight window is quiet at 23:59', () => assert.equal(insideQuietHours(local(1, '23:59'), tz, overnight), true));
  test('an overnight window is quiet at midnight', () => assert.equal(insideQuietHours(local(2, '00:00'), tz, overnight), true));
  test('an overnight window is quiet at 07:59', () => assert.equal(insideQuietHours(local(2, '07:59'), tz, overnight), true));
  test('an overnight window is not quiet at 08:00 exactly', () => assert.equal(insideQuietHours(local(2, '08:00'), tz, overnight), false));
  test('an overnight window is not quiet at noon', () => assert.equal(insideQuietHours(local(2, '12:00'), tz, overnight), false));
  test('a same day window is not quiet one minute before it starts', () => assert.equal(insideQuietHours(local(1, '11:59'), tz, midday), false));
  test('a same day window is quiet at its start', () => assert.equal(insideQuietHours(local(1, '12:00'), tz, midday), true));
  test('a same day window is quiet one minute before it ends', () => assert.equal(insideQuietHours(local(1, '13:59'), tz, midday), true));
  test('a same day window is not quiet at its end', () => assert.equal(insideQuietHours(local(1, '14:00'), tz, midday), false));
  test('a same day window is not quiet at night', () => assert.equal(insideQuietHours(local(1, '23:00'), tz, midday), false));
  test('no quiet hours are never quiet', () => assert.equal(insideQuietHours(local(1, '23:00'), tz, null), false));

  test('an overnight window ends the next morning when started in the evening', () => {
    assert.equal(quietHoursEnd(local(1, '22:00'), tz, overnight)?.toISOString(), '2026-06-02T12:00:00.000Z');
  });

  test('an overnight window ends the same morning when queried after midnight', () => {
    assert.equal(quietHoursEnd(local(2, '03:00'), tz, overnight)?.toISOString(), '2026-06-02T12:00:00.000Z');
  });

  test('an overnight window starting exactly at 21:00 ends the next morning', () => {
    assert.equal(quietHoursEnd(local(1, '21:00'), tz, overnight)?.toISOString(), '2026-06-02T12:00:00.000Z');
  });

  test('the end of an overnight window just before 08:00 is one minute away', () => {
    assert.equal(quietHoursEnd(local(2, '07:59'), tz, overnight)?.toISOString(), '2026-06-02T12:00:00.000Z');
  });

  test('there is no end at exactly 08:00', () => {
    assert.equal(quietHoursEnd(local(2, '08:00'), tz, overnight), undefined);
  });

  test('there is no end outside the window', () => {
    assert.equal(quietHoursEnd(local(1, '15:00'), tz, overnight), undefined);
  });

  test('there is no end without quiet hours', () => {
    assert.equal(quietHoursEnd(local(1, '23:00'), tz, null), undefined);
  });

  test('a same day window ends the same day', () => {
    assert.equal(quietHoursEnd(local(1, '12:30'), tz, midday)?.toISOString(), '2026-06-01T18:00:00.000Z');
  });

  test('a same day window has no end outside it', () => {
    assert.equal(quietHoursEnd(local(1, '14:00'), tz, midday), undefined);
  });

  test('an overnight window crossing a month end ends on the first', () => {
    assert.equal(quietHoursEnd(new Date('2026-06-30T22:00:00-04:00'), tz, overnight)?.toISOString(), '2026-07-01T12:00:00.000Z');
  });

  test('an overnight window crossing a year end ends on january first', () => {
    assert.equal(quietHoursEnd(new Date('2026-12-31T22:00:00-05:00'), tz, overnight)?.toISOString(), '2027-01-01T13:00:00.000Z');
  });

  test('the night before spring forward ends at 08:00 daylight time', () => {
    assert.equal(quietHoursEnd(new Date('2026-03-07T23:00:00-05:00'), tz, overnight)?.toISOString(), '2026-03-08T12:00:00.000Z');
  });

  test('the night before fall back ends at 08:00 standard time', () => {
    assert.equal(quietHoursEnd(new Date('2026-10-31T23:00:00-04:00'), tz, overnight)?.toISOString(), '2026-11-01T13:00:00.000Z');
  });

  test('a query inside the repeated hour on fall back day still ends at 08:00 standard time', () => {
    assert.equal(quietHoursEnd(new Date('2026-11-01T01:30:00-05:00'), tz, overnight)?.toISOString(), '2026-11-01T13:00:00.000Z');
  });

  test('London in summer ends at 08:00 BST', () => {
    assert.equal(quietHoursEnd(new Date('2026-07-01T22:00:00+01:00'), 'Europe/London', overnight)?.toISOString(), '2026-07-02T07:00:00.000Z');
  });

  test('Adelaide ends at 08:00 ACST', () => {
    assert.equal(quietHoursEnd(new Date('2026-07-01T22:00:00+09:30'), 'Australia/Adelaide', overnight)?.toISOString(), '2026-07-01T22:30:00.000Z');
  });

  test('a half hour boundary is respected', () => {
    const range = parseQuietHours('20:30-07:30');
    assert.equal(insideQuietHours(new Date('2026-07-01T20:29:00+09:30'), 'Australia/Adelaide', range), false);
    assert.equal(insideQuietHours(new Date('2026-07-01T20:30:00+09:30'), 'Australia/Adelaide', range), true);
    assert.equal(quietHoursEnd(new Date('2026-07-01T21:00:00+09:30'), 'Australia/Adelaide', range)?.toISOString(), '2026-07-01T22:00:00.000Z');
  });
});

describe('overnight business hours', () => {
  const FRIDAY_NIGHT = schedule('fri 18:00-02:00');

  test('a friday night window is open past midnight and closes at 02:00 saturday', () => {
    // 2026-06-05 is a Friday; New York is UTC-4 in June.
    assert.equal(open('2026-06-05T21:59:00Z', FRIDAY_NIGHT), false);
    assert.equal(open('2026-06-05T22:00:00Z', FRIDAY_NIGHT), true);
    assert.equal(open('2026-06-06T03:30:00Z', FRIDAY_NIGHT), true);
    assert.equal(open('2026-06-06T05:59:00Z', FRIDAY_NIGHT), true);
    assert.equal(open('2026-06-06T06:00:00Z', FRIDAY_NIGHT), false);
  });

  test('a sunday night window is open into monday morning', () => {
    const sundayNight = schedule('sun 22:00-03:00');
    assert.equal(open('2026-06-08T03:30:00Z', sundayNight), true);
    assert.equal(open('2026-06-08T06:59:00Z', sundayNight), true);
    assert.equal(open('2026-06-08T07:00:00Z', sundayNight), false);
    assert.equal(open('2026-06-01T03:30:00Z', sundayNight), true);
  });

  test('a closed date closes the window that opens on it, past midnight too', () => {
    const closedFriday = schedule('fri 18:00-02:00', 'America/New_York', ['2026-06-05']);
    assert.equal(open('2026-06-05T23:00:00Z', closedFriday), false);
    assert.equal(open('2026-06-06T05:00:00Z', closedFriday), false);
    assert.equal(open('2026-06-12T23:00:00Z', closedFriday), true);
  });

  test('a closed date leaves the early hours of the window opened the night before', () => {
    const closedSaturday = schedule('fri 18:00-02:00', 'America/New_York', ['2026-06-06']);
    assert.equal(open('2026-06-06T05:00:00Z', closedSaturday), true);
  });

  test('the old two entry workaround keeps working', () => {
    const workaround = schedule('fri 18:00-24:00; sat 00:00-02:00');
    assert.equal(open('2026-06-05T21:59:00Z', workaround), false);
    assert.equal(open('2026-06-06T03:30:00Z', workaround), true);
    assert.equal(open('2026-06-06T05:59:00Z', workaround), true);
    assert.equal(open('2026-06-06T06:00:00Z', workaround), false);
  });

  // A simple reference: open when the local clock is inside a window that opened today, or
  // inside the early part of an overnight window that opened yesterday.
  const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  type Entry = { day: number; start: number; end: number };
  const reference = (entries: Entry[], weekday: number, minutes: number): boolean =>
    entries.some(({ day, start, end }) => {
      const overnight = end <= start;
      if (day === weekday && minutes >= start && (overnight || minutes < end)) return true;
      return overnight && (day + 1) % 7 === weekday && minutes < end;
    });
  const minute = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3, 5));

  const weeks: [string, string, string][] = [
    ['a June week in New York', 'America/New_York', '2026-06-01T04:00:00Z'],
    ['the March daylight saving week in New York', 'America/New_York', '2026-03-05T05:00:00Z'],
    ['the November daylight saving week in New York', 'America/New_York', '2026-10-29T04:00:00Z'],
    ['the March daylight saving week in London', 'Europe/London', '2026-03-26T00:00:00Z'],
    ['a week in Adelaide', 'Australia/Adelaide', '2026-03-29T13:30:00Z'],
  ];
  const HOURS = 'mon-thu 17:00-23:00; fri 18:00-02:00; sat 20:00-03:30; sun 22:00-01:00';
  const entries: Entry[] = HOURS.split(';').flatMap((part) => {
    const [days = '', range = ''] = part.trim().split(' ');
    const [first = '', last = first] = days.split('-');
    const [start = '', end = ''] = range.split('-');
    const out: Entry[] = [];
    for (let day = DAYS.indexOf(first); day <= DAYS.indexOf(last); day++) out.push({ day, start: minute(start), end: minute(end) });
    return out;
  });

  for (const [name, timezone, from] of weeks) {
    test(`matches a minute by minute reference over ${name}`, () => {
      const s = schedule(HOURS, timezone);
      const begin = Date.parse(from);
      for (let at = begin; at < begin + 8 * 24 * 60 * 60_000; at += 60_000) {
        const instant = new Date(at);
        const clock = localClock(instant, timezone);
        assert.equal(isOpen(instant, s), reference(entries, clock.weekday, clock.minutes), `${instant.toISOString()} in ${timezone}`);
      }
    });
  }
});
