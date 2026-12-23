/** Raw identifiers only. Reject separators, escapes and URL normalization
 * characters before any transport (including SDK paths) sees the value. */
export function isPathSegment(value: string): boolean {
  return value.length > 0 && value !== '.' && value !== '..' && !/[\\/%?#\s\p{Cc}]/u.test(value);
}

export function pathSegment(value: string | number): string {
  const raw = String(value);
  if (!isPathSegment(raw)) throw new Error('Invalid APS path segment');
  return encodeURIComponent(raw);
}
