const MS_PER_DAY = 86_400_000;

const PARTS_FORMAT = new Intl.DateTimeFormat('en-US', {
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/**
 * Offset of the configured zone at `now`, in milliseconds. Django's cleanup
 * builds a naive local wall clock and asks the ORM to interpret it in the
 * active zone, so the same current offset is used before and after the
 * subtraction (it cancels out, but we keep the zone explicit here).
 */
function localOffsetMs(now: Date, timeZone: string): number {
  const parts = PARTS_FORMAT.formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value);
  const wallClockAsUtc = Date.UTC(
    value('year'),
    value('month') - 1,
    value('day'),
    value('hour'),
    value('minute'),
    value('second'),
  );
  return wallClockAsUtc - Math.floor(now.getTime() / 1000) * 1000;
}

/** Cutoff used by both the HTTP cleanup and the scheduled maintenance job. */
export function cleanupCutoff(days: number, timeZone: string, now: Date = new Date()): Date {
  const offset = localOffsetMs(now, timeZone);
  const localWallClockMs = now.getTime() + offset;
  return new Date(localWallClockMs - days * MS_PER_DAY - offset);
}
