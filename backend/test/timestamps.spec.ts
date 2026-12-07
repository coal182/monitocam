import { formatLocalMinute, formatLocalTimestamp, formatUtcTimestamp } from '../src/database/timestamps';

describe('contract timestamps', () => {
  it('renders metadata timestamps as UTC with millisecond precision', () => {
    expect(formatUtcTimestamp(new Date('2026-11-27T20:37:14.886456Z'))).toBe('2026-11-27T20:37:14.886Z');
  });

  it('renders the derived timestamp in Madrid in winter with its offset', () => {
    expect(formatLocalTimestamp(new Date('2026-11-27T20:37:14.886Z'), 'Europe/Madrid')).toBe(
      '2026-11-27T21:37:14.886+01:00',
    );
  });

  it('renders the derived timestamp in Madrid in summer with its offset', () => {
    expect(formatLocalTimestamp(new Date('2026-07-27T20:37:14.006Z'), 'Europe/Madrid')).toBe(
      '2026-07-27T22:37:14.006+02:00',
    );
  });

  it('renders the configured zone wall clock for fragment filenames', () => {
    expect(formatLocalMinute(new Date('2026-11-27T20:37:14.886Z'), 'Europe/Madrid')).toBe(
      '2026-11-27_21-37',
    );
    expect(formatLocalMinute(new Date('2026-11-27T20:37:14.886Z'), 'UTC')).toBe(
      '2026-11-27_20-37',
    );
  });

  it('renders UTC for a UTC-configured deployment', () => {
    expect(formatLocalTimestamp(new Date('2026-11-27T20:37:14.886Z'), 'UTC')).toBe(
      '2026-11-27T20:37:14.886+00:00',
    );
  });
});
