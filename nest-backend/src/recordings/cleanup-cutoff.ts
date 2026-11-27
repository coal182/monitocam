const MS_PER_DAY = 86_400_000;

/**
 * Cutoff used by both the HTTP cleanup and the scheduled maintenance job.
 * Django builds a naive local wall clock and lets the ORM interpret it in the
 * active zone; adding and subtracting the same offset cancels out, so the
 * equivalent instant is simply `now - days` in absolute time.
 */
export function cleanupCutoff(days: number, now: Date = new Date()): Date {
  return new Date(now.getTime() - days * MS_PER_DAY);
}
