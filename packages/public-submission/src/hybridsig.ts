// HS1 - podpis hybrydowy (SPEC.md §HS1):
//   sk  = ed_seed[32] ‖ mldsa_seed[32]                      64 B
//   pk  = ed_pk[32] ‖ mldsa_pk[1952]                        1984 B
//   sig = Ed25519(ed_seed, M) ‖ ML-DSA-65.Sign(sk, M, ctx="")   3373 B
// Weryfikacja: oba składniki poprawne. Ed25519 ścisły (RFC 8032: kanoniczne kodowania, S < L,
// bez punktów małego rzędu w kluczu). ML-DSA-65 czyste (FIPS 204), pusty kontekst.

import { ed25519 } from '@noble/curves/ed25519.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { concatBytes } from './bytes';
import {
  ED25519_PUBLIC_SIZE,
  ED25519_SEED_SIZE,
  ED25519_SIG_SIZE,
  HS1_PUBLIC_SIZE,
  HS1_SECRET_SIZE,
  HS1_SIG_SIZE,
} from './constants';

const SECRET_SIZE_ERROR = 'klucz HS1 musi mieć 64 B';

/** Klucz publiczny HS1 (1984 B) z klucza prywatnego (64 B). */
export function hs1PublicKey(secret: Uint8Array): Uint8Array {
  if (secret.length !== HS1_SECRET_SIZE) throw new Error(SECRET_SIZE_ERROR);
  const mldsa = ml_dsa65.keygen(secret.subarray(ED25519_SEED_SIZE));
  try {
    return concatBytes(ed25519.getPublicKey(secret.subarray(0, ED25519_SEED_SIZE)), mldsa.publicKey);
  } finally {
    mldsa.secretKey.fill(0);
  }
}

/**
 * Podpis HS1. ML-DSA domyślnie z losowością (hedged, FIPS 204); `deterministic` tylko dla
 * wektorów testowych (rnd = 0^32).
 */
export function hs1Sign(secret: Uint8Array, message: Uint8Array, options: { deterministic?: boolean } = {}): Uint8Array {
  if (secret.length !== HS1_SECRET_SIZE) throw new Error(SECRET_SIZE_ERROR);
  const mldsa = ml_dsa65.keygen(secret.subarray(ED25519_SEED_SIZE));
  try {
    return concatBytes(
      ed25519.sign(message, secret.subarray(0, ED25519_SEED_SIZE)),
      ml_dsa65.sign(message, mldsa.secretKey, options.deterministic ? { extraEntropy: false } : {}),
    );
  } finally {
    mldsa.secretKey.fill(0);
  }
}

/** Weryfikacja HS1: oba podpisy poprawne. Nigdy nie rzuca (złe długości = false). */
export function hs1Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== HS1_PUBLIC_SIZE || signature.length !== HS1_SIG_SIZE) return false;
  try {
    const edOk = ed25519.verify(
      signature.subarray(0, ED25519_SIG_SIZE),
      message,
      publicKey.subarray(0, ED25519_PUBLIC_SIZE),
      { zip215: false },
    );
    const mldsaOk = ml_dsa65.verify(signature.subarray(ED25519_SIG_SIZE), message, publicKey.subarray(ED25519_PUBLIC_SIZE));
    return edOk && mldsaOk;
  } catch {
    return false;
  }
}

/** Czy pierwsze 32 B klucza HS1 to kanoniczny punkt Ed25519 (kontrola plików signers.d). */
export function hs1PublicKeyWellFormed(publicKey: Uint8Array): boolean {
  if (publicKey.length !== HS1_PUBLIC_SIZE) return false;
  try {
    const point = ed25519.Point.fromBytes(publicKey.subarray(0, ED25519_PUBLIC_SIZE), false);
    return !point.isSmallOrder();
  } catch {
    return false;
  }
}

export function hs1RandomSecret(): Uint8Array {
  return randomBytes(HS1_SECRET_SIZE);
}
