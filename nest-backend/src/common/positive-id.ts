/**
 * Parse an untrusted numeric id. `null` means "no such id", so callers can turn
 * a missing or invalid identifier into the same 404 they use for a missing row.
 */
export function positiveId(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return null;
  }
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
