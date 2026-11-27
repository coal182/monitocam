interface WallClock {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) {
    return cached;
  }
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  formatterCache.set(timeZone, created);
  return created;
}

function wallClock(date: Date, timeZone: string): WallClock {
  const values: Record<string, string> = {};
  for (const part of formatter(timeZone).formatToParts(date)) {
    if (part.type !== 'literal') {
      values[part.type] = part.value;
    }
  }
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour,
    minute: values.minute,
    second: values.second,
  };
}

function offsetMinutes(date: Date, timeZone: string): number {
  const clock = wallClock(date, timeZone);
  const wallClockAsUtc = Date.UTC(
    Number(clock.year),
    Number(clock.month) - 1,
    Number(clock.day),
    Number(clock.hour),
    Number(clock.minute),
    Number(clock.second),
  );
  return Math.round((wallClockAsUtc - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
}

function signedOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const absolute = Math.abs(minutes);
  const hours = Math.floor(absolute / 60);
  const remainder = absolute % 60;
  return `${sign}${String(hours).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
}

/** Local wall clock used in fragment filenames, e.g. `2026-11-27_20-37`. */
export function formatLocalMinute(date: Date, timeZone: string): string {
  const clock = wallClock(date, timeZone);
  return `${clock.year}-${clock.month}-${clock.day}_${clock.hour}-${clock.minute}`;
}

/** Metadata timestamps are ISO UTC with millisecond precision. */
export function formatUtcTimestamp(date: Date): string {
  return date.toISOString();
}

/** The derived presentation timestamp keeps the configured zone's offset. */
export function formatLocalTimestamp(date: Date, timeZone: string): string {
  const clock = wallClock(date, timeZone);
  const milliseconds = String(date.getUTCMilliseconds()).padStart(3, '0');
  return (
    `${clock.year}-${clock.month}-${clock.day}T${clock.hour}:${clock.minute}:${clock.second}` +
    `.${milliseconds}${signedOffset(offsetMinutes(date, timeZone))}`
  );
}
