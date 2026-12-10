/**
 * Minutes from local midnight. A window that crosses midnight is stored as two segments: the
 * evening on the day it opens, and the early hours on the next day, marked as opened the day
 * before so a closed date can follow the day the window opens on.
 */
export type Segment = [start: number, end: number] | [start: number, end: number, openedDayBefore: true];
export type Windows = Record<number, Segment[]>;

export interface QuietHours {
  start: number;
  end: number;
}

const DAY_NAMES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const FULL_DAY_NAMES = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

function offsetMs(utc: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utc));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(utc / 1000) * 1000;
}

export function zonedTime(date: string, hour: number, minute: number, timeZone: string): Date {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - offsetMs(guess, timeZone);
  return new Date(guess - offsetMs(first, timeZone));
}

export function localDate(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}

export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export function isRealDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

export interface LocalClock {
  date: string;
  minutes: number;
  weekday: number;
}

export function localClock(instant: Date, timeZone: string): LocalClock {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', weekday: 'short', hour: '2-digit', minute: '2-digit' }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const weekday = DAY_NAMES.indexOf(get('weekday').slice(0, 3).toLowerCase());
  return { date: localDate(instant, timeZone), minutes: Number(get('hour')) * 60 + Number(get('minute')), weekday };
}

function parseClock(text: string, allowMidnightEnd = false): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) throw new Error(`"${text.trim()}" is not a time. Write times as 09:00 or 17:30.`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (allowMidnightEnd && hour === 24 && minute === 0) return 1440;
  if (hour > 23 || minute > 59) throw new Error(`"${text.trim()}" is not a time of day. Use 00:00 to 23:59.`);
  return hour * 60 + minute;
}

function dayIndex(token: string): number {
  const name = token.trim().toLowerCase();
  const short = DAY_NAMES.indexOf(name);
  return short >= 0 ? short : FULL_DAY_NAMES.indexOf(name);
}

function parseDays(text: string): number[] {
  const days: number[] = [];
  for (const part of text.split(',')) {
    const [first = '', last] = part.trim().toLowerCase().split('-');
    const start = dayIndex(first);
    const end = last === undefined ? start : dayIndex(last);
    if (start < 0 || end < 0) throw new Error(`"${part.trim()}" is not a day. Use mon, tue, wed, thu, fri, sat or sun.`);
    if (end < start) throw new Error(`The range "${part.trim()}" runs backwards. Write it in week order, such as mon-fri.`);
    for (let day = start; day <= end; day++) days.push(day);
  }
  if (days.length === 0) throw new Error('An hours entry needs at least one day.');
  return days;
}

export function parseHours(text: string): Windows {
  const found: Windows = {};
  for (const entry of text.split(';').map((e) => e.trim()).filter(Boolean)) {
    const cut = entry.lastIndexOf(' ');
    const range = cut < 0 ? '' : entry.slice(cut + 1);
    const [opens, closes] = range.split('-');
    if (cut < 0 || !opens || !closes) throw new Error(`"${entry}" is not an hours entry. Write it as mon-fri 09:00-17:00.`);
    const start = parseClock(opens);
    const end = parseClock(closes, true);
    if (end === start) throw new Error(`"${entry}" opens and closes at the same time. Write a range such as mon-fri 09:00-17:00, or fri 18:00-02:00 for hours past midnight.`);
    for (const day of parseDays(entry.slice(0, cut))) {
      found[day] ??= [];
      if (end > start) {
        found[day].push([start, end]);
        continue;
      }
      // Crosses midnight: the rest of this day, then the next day (Sunday runs into Monday).
      found[day].push([start, 1440]);
      if (end > 0) {
        const next = (day + 1) % 7;
        found[next] ??= [];
        found[next].push([0, end, true]);
      }
    }
  }
  for (const [day, windows] of Object.entries(found)) {
    windows.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < windows.length; i++) {
      if (windows[i]![0] < windows[i - 1]![1]) throw new Error(`The hours for ${FULL_DAY_NAMES[Number(day)]} overlap.`);
    }
  }
  if (Object.keys(found).length === 0) throw new Error('Business hours are empty. Write them as mon-fri 09:00-17:00; sat 09:00-13:00, or leave the setting out to treat every hour as open.');
  return found;
}

export function parseQuietHours(text: string): QuietHours {
  const [start, end, extra] = text.split('-');
  if (!start || !end || extra !== undefined) throw new Error(`"${text}" is not a quiet hours range. Write it as 21:00-08:00.`);
  const range = { start: parseClock(start), end: parseClock(end) };
  if (range.start === range.end) throw new Error('Quiet hours start and end at the same time. Leave the setting empty to turn quiet hours off.');
  return range;
}

export function parseClosedDates(text: string): string[] {
  const dates = text.split(',').map((d) => d.trim()).filter(Boolean);
  const bad = dates.find((d) => !isRealDate(d));
  if (bad) throw new Error(`"${bad}" is not a date. Write closed dates as 2026-12-25, separated by commas.`);
  return dates;
}

export interface Schedule {
  timezone: string;
  windows: Windows | null;
  closedDates: string[];
}

export function isOpen(now: Date, schedule: Schedule): boolean {
  if (!schedule.windows) return true;
  const clock = localClock(now, schedule.timezone);
  // A closed date closes the windows that open on it, including the part of an overnight
  // window that runs past midnight, and leaves the early hours of a window opened the day before.
  const closedToday = schedule.closedDates.includes(clock.date);
  const closedYesterday = schedule.closedDates.includes(addDays(clock.date, -1));
  return (schedule.windows[clock.weekday] ?? []).some(
    ([start, end, openedDayBefore]) => !(openedDayBefore ? closedYesterday : closedToday) && clock.minutes >= start && clock.minutes < end,
  );
}

export function insideQuietHours(now: Date, timezone: string, quiet: QuietHours | null): boolean {
  if (!quiet) return false;
  const { minutes } = localClock(now, timezone);
  return quiet.start < quiet.end ? minutes >= quiet.start && minutes < quiet.end : minutes >= quiet.start || minutes < quiet.end;
}

export function quietHoursEnd(now: Date, timezone: string, quiet: QuietHours | null): Date | undefined {
  if (!insideQuietHours(now, timezone, quiet) || !quiet) return undefined;
  const clock = localClock(now, timezone);
  const endsTomorrow = quiet.start >= quiet.end && clock.minutes >= quiet.start;
  const date = endsTomorrow ? addDays(clock.date, 1) : clock.date;
  return zonedTime(date, Math.floor(quiet.end / 60), quiet.end % 60, timezone);
}
