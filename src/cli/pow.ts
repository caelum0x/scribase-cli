/**
 * Solves the proof-of-work challenge a Scribase deployment may ask for before
 * it creates an anonymous temporary project: find a nonce so that
 * `sha256("<challenge>:<nonce>")` starts with `bits` zero bits.
 */

import { createHash } from 'node:crypto';

export function leadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    bits += Math.clz32(byte) - 24;
    break;
  }
  return bits;
}

/** Returns a nonce solving the challenge (digits only), or throws after `maxAttempts`. */
export function solveChallenge(challenge: string, bits: number, maxAttempts = 1 << 28): string {
  if (bits <= 0) return '0';
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const nonce = attempt.toString(36);
    const digest = createHash('sha256').update(`${challenge}:${nonce}`).digest();
    if (leadingZeroBits(digest) >= bits) return nonce;
  }
  throw new Error(`no proof-of-work solution within ${maxAttempts} attempts`);
}
