/**
 * Idempotency keys. Every mutating /v1 endpoint requires an `Idempotency-Key`
 * header (1..128 chars) so a retried request replays the first outcome instead
 * of duplicating work. The client mints one automatically when a caller does
 * not supply their own; agents are encouraged to pass a stable, meaningful key
 * (e.g. derived from a plan step) so a re-run is a no-op.
 */

/** Contract bound from `parameters.IdempotencyKey`. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
export const MIN_IDEMPOTENCY_KEY_LENGTH = 1;

/**
 * Generate a fresh RFC 4122 v4 idempotency key. Uses the platform
 * `crypto.randomUUID` (Node >= 22 and every modern runtime expose it globally),
 * falling back to `crypto.getRandomValues` if a host stubs the former out.
 */
export function newIdempotencyKey(): string {
  const c: Crypto | undefined = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') {
    return c.randomUUID();
  }
  if (c && typeof c.getRandomValues === 'function') {
    return uuidFromRandomBytes(c);
  }
  throw new Error(
    'no Web Crypto available to generate an idempotency key; pass an explicit `idempotencyKey`',
  );
}

/**
 * Validate a caller-supplied key against the contract bounds. Returns the key
 * unchanged so it can be used inline; throws {@link RangeError} otherwise.
 */
export function assertIdempotencyKey(key: string): string {
  if (
    key.length < MIN_IDEMPOTENCY_KEY_LENGTH ||
    key.length > MAX_IDEMPOTENCY_KEY_LENGTH
  ) {
    throw new RangeError(
      `idempotency key must be ${MIN_IDEMPOTENCY_KEY_LENGTH}..${MAX_IDEMPOTENCY_KEY_LENGTH} characters, got ${key.length}`,
    );
  }
  return key;
}

/** Resolve an effective key: validate an explicit one, or mint a new one. */
export function resolveIdempotencyKey(explicit?: string): string {
  return explicit === undefined
    ? newIdempotencyKey()
    : assertIdempotencyKey(explicit);
}

function uuidFromRandomBytes(c: Crypto): string {
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  // Set version (4) and variant (10xx) bits per RFC 4122 §4.4.
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
  const hex: string[] = [];
  for (let i = 0; i < bytes.length; i += 1) {
    hex.push((bytes[i] as number).toString(16).padStart(2, '0'));
  }
  return (
    `${hex[0]}${hex[1]}${hex[2]}${hex[3]}-` +
    `${hex[4]}${hex[5]}-` +
    `${hex[6]}${hex[7]}-` +
    `${hex[8]}${hex[9]}-` +
    `${hex[10]}${hex[11]}${hex[12]}${hex[13]}${hex[14]}${hex[15]}`
  );
}
