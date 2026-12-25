/** The count in a Shields answer, `790` or `1.2k`. It answers 200 with a phrase when it has none. */
export function starCount(body: unknown): string | null {
  const value = (body as { value?: unknown } | null)?.value;
  return typeof value === 'string' && /^\d+(\.\d+)?[kM]?$/.test(value) ? value : null;
}
