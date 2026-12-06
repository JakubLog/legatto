// XS1 - szyfrowanie do klucza biura (SPEC.md §XS1):
//   (ct_kem[1120], ss[32]) = X-Wing.Encaps(office_pk)
//   okm = HKDF-SHA256(ikm=ss, salt="", info="legatto-forms-v2 seal\0" ‖ slot ‖ 0x00 ‖ office_kid[8], L=44)
//   out = ct_kem ‖ ChaCha20-Poly1305(key=okm[0..32], nonce=okm[32..44], aad="", msg)
// X-Wing = ml_kem768_x25519 z @noble/post-quantum (kombinator SHA3-256 wiąże ct_X i pk_X).
// Klucz prywatny biura = seed X-Wing 32 B; klucz publiczny 1216 B.

import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';
import { concatBytes, utf8 } from './bytes';
import {
  SEAL_INFO_PREFIX,
  SEAL_OVERHEAD,
  XWING_CT_SIZE,
  XWING_PUBLIC_SIZE,
  XWING_RAND_SIZE,
  XWING_SECRET_SIZE,
  type SealSlot,
} from './constants';
import { keyIdBytes } from './kid';

/** okm XS1 (klucz 32 B ‖ nonce 12 B) z sekretu X-Wing; eksport dla wektorów i kontroli niezależnej. */
export function sealKeyMaterial(sharedSecret: Uint8Array, slot: SealSlot, officePublic: Uint8Array): Uint8Array {
  const info = concatBytes(utf8(SEAL_INFO_PREFIX), utf8(slot), new Uint8Array([0]), keyIdBytes(officePublic));
  return hkdf(sha256, sharedSecret, new Uint8Array(0), info, 44);
}

/** Szyfruje wiadomość kluczem publicznym biura. Wynik: msg.length + 1136 B. */
export function seal(message: Uint8Array, officePublic: Uint8Array, slot: SealSlot, kemRand?: Uint8Array): Uint8Array {
  if (officePublic.length !== XWING_PUBLIC_SIZE) throw new Error('klucz publiczny X-Wing musi mieć 1216 B');
  if (kemRand !== undefined && kemRand.length !== XWING_RAND_SIZE) throw new Error('losowość X-Wing musi mieć 64 B');
  const { cipherText, sharedSecret } = xwing.encapsulate(officePublic, kemRand);
  const okm = sealKeyMaterial(sharedSecret, slot, officePublic);
  try {
    return concatBytes(cipherText, chacha20poly1305(okm.subarray(0, 32), okm.subarray(32, 44)).encrypt(message));
  } finally {
    okm.fill(0);
    sharedSecret.fill(0);
  }
}

/** Otwiera XS1 seedem biura. Zły klucz, zły slot albo zmieniony szyfrogram rzuca. */
export function sealOpen(sealed: Uint8Array, officeSecret: Uint8Array, slot: SealSlot): Uint8Array {
  if (sealed.length < SEAL_OVERHEAD) throw new Error('szyfrogram za krótki');
  if (officeSecret.length !== XWING_SECRET_SIZE) throw new Error('klucz prywatny X-Wing musi mieć 32 B');
  const sharedSecret = xwing.decapsulate(sealed.subarray(0, XWING_CT_SIZE), officeSecret);
  const okm = sealKeyMaterial(sharedSecret, slot, xwing.getPublicKey(officeSecret));
  try {
    return chacha20poly1305(okm.subarray(0, 32), okm.subarray(32, 44)).decrypt(sealed.subarray(XWING_CT_SIZE));
  } finally {
    okm.fill(0);
    sharedSecret.fill(0);
  }
}

export function formKeyPublic(secret: Uint8Array): Uint8Array {
  if (secret.length !== XWING_SECRET_SIZE) throw new Error('klucz prywatny X-Wing musi mieć 32 B');
  return xwing.getPublicKey(secret);
}

export function formKeyRandomSecret(): Uint8Array {
  return xwing.keygen().secretKey;
}
