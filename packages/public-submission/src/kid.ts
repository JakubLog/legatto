import { sha256 } from '@noble/hashes/sha2.js';
import { toHex } from './bytes';

/** Identyfikator klucza (surowy): pierwsze 8 B SHA-256 klucza publicznego. */
export function keyIdBytes(publicKey: Uint8Array): Uint8Array {
  return sha256(publicKey).subarray(0, 8);
}

/** Identyfikator klucza: pierwsze 8 B SHA-256 klucza publicznego (hex, 16 znaków). */
export function keyId(publicKey: Uint8Array): string {
  return toHex(keyIdBytes(publicKey));
}
