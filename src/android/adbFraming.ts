/** The ADB host protocol writes every length as exactly four hex digits. */
const LENGTH = /^[0-9a-f]{4}$/i;

/**
 * Frames a request for an ADB server: its length in bytes as four hex digits, then the
 * text. Throws RangeError for text that four digits cannot describe.
 */
export function frameAdbRequest(request: string): string {
  const length = Buffer.byteLength(request);
  if (length > 0xffff) throw new RangeError('an ADB request cannot be longer than 65535 bytes');
  return length.toString(16).padStart(4, '0') + request;
}

/**
 * The length a four-character prefix states, or undefined unless it is exactly four hex
 * digits. `parseInt` alone would accept `12zz` as 18, or a sign, so nothing else may.
 */
export function parseAdbLength(prefix: string): number | undefined {
  return LENGTH.test(prefix) ? parseInt(prefix, 16) : undefined;
}
