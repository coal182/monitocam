const MS_PER_DAY = 86_400_000;

/**
 * The HTTP cleanup and the scheduled maintenance job share this cutoff, which
 * is simply `now - days` in absolute time.
 */
export function cleanupCutoff(days: number, now: Date = new Date()): Date {
  return new Date(now.getTime() - days * MS_PER_DAY);
}
