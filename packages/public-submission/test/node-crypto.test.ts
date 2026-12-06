// Kontrola niezależna LGF2: wektory sprawdzane wyłącznie przez node:crypto (OpenSSL ≥ 3.5), bez
// @noble/* i bez kodu pakietu - druga implementacja X-Wing, HKDF, ChaCha20-Poly1305, Ed25519 i ML-DSA-65.
// Z pakietu tylko hs1Verify i sealOpen w testach interop (node:crypto składa, pakiet weryfikuje/otwiera).

import * as nodeCrypto from 'node:crypto';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  sign,
  verify,
  type KeyObject,
  type SignKeyObjectInput,
} from 'node:crypto';
import { describe, expect, it } from 'vitest';
import vectors from './vectors.json';
import { hs1Verify, sealOpen, SLOT_FORM } from '../src/index';

// @types/node 22 w repo nie zna KEM ani kontekstu podpisu (Node ≥ 24.7 z OpenSSL ≥ 3.5 je ma).
const { encapsulate, decapsulate } = nodeCrypto as unknown as {
  encapsulate(key: KeyObject): { sharedKey: Buffer; ciphertext: Buffer };
  decapsulate(key: KeyObject, ciphertext: Buffer): Buffer;
};

const b64 = (s: string) => Buffer.from(s, 'base64');
const der = (hex: string, ...parts: Buffer[]) => Buffer.concat([Buffer.from(hex, 'hex'), ...parts]);

// DER: PKCS#8 w postaci „tylko seed” (RFC 9881 / draft-ietf-lamps-kyber-certificates) i SPKI.
const MLDSA65_PKCS8_SEED = '3034020100300b060960864801650304031204228020';
const MLDSA65_SPKI = '308207b2300b0609608648016503040312038207a100';
const MLKEM768_PKCS8_SEED = '3054020100300b060960864801650304040204428040';
const X25519_PKCS8 = '302e020100300506032b656e04220420';
const X25519_SPKI = '302a300506032b656e032100';
const ED25519_SPKI = '302a300506032b6570032100';
const ED25519_PKCS8 = '302e020100300506032b657004220420';
const XWING_LABEL = Buffer.from('5c2e2f2f5e5c', 'hex'); // "\.//^\"

const rawPublic = (key: KeyObject, size: number) => key.export({ format: 'der', type: 'spki' }).subarray(-size);

/** HS1 przez node:crypto: Ed25519 i ML-DSA-65 (pusty kontekst) osobno. */
function hs1VerifyNode(pk: Buffer, msg: Buffer, sig: Buffer): { ed: boolean; mldsa: boolean } {
  return {
    ed: verify(null, msg, createPublicKey({ key: der(ED25519_SPKI, pk.subarray(0, 32)), format: 'der', type: 'spki' }), sig.subarray(0, 64)),
    mldsa: verify(null, msg, createPublicKey({ key: der(MLDSA65_SPKI, pk.subarray(32)), format: 'der', type: 'spki' }), sig.subarray(64)),
  };
}

/** Klucz biura X-Wing z seeda: SHAKE256(seed, 96) → ML-KEM-768 (d‖z) i X25519 (32 B). */
function xwingKeys(seed: Buffer) {
  const expanded = createHash('shake256', { outputLength: 96 }).update(seed).digest();
  const mlkem = createPrivateKey({ key: der(MLKEM768_PKCS8_SEED, expanded.subarray(0, 64)), format: 'der', type: 'pkcs8' });
  const x25519 = createPrivateKey({ key: der(X25519_PKCS8, expanded.subarray(64, 96)), format: 'der', type: 'pkcs8' });
  const pkM = rawPublic(createPublicKey(mlkem), 1184);
  const pkX = rawPublic(createPublicKey(x25519), 32);
  return { mlkem, x25519, pkX, publicKey: Buffer.concat([pkM, pkX]) };
}

/** XS1 open przez node:crypto: decaps X-Wing, HKDF-SHA256, ChaCha20-Poly1305. */
function xs1OpenNode(sealed: Buffer, seed: Buffer, slot: string) {
  const keys = xwingKeys(seed);
  const ctM = sealed.subarray(0, 1088);
  const ctX = sealed.subarray(1088, 1120);
  const ssM = decapsulate(keys.mlkem, ctM);
  const ssX = diffieHellman({ privateKey: keys.x25519, publicKey: createPublicKey({ key: der(X25519_SPKI, ctX), format: 'der', type: 'spki' }) });
  const ss = createHash('sha3-256').update(Buffer.concat([ssM, ssX, ctX, keys.pkX, XWING_LABEL])).digest();
  const kid = createHash('sha256').update(keys.publicKey).digest().subarray(0, 8);
  const info = Buffer.concat([Buffer.from(`legatto-forms-v2 seal\0${slot}\0`), kid]);
  const okm = Buffer.from(hkdfSync('sha256', ss, Buffer.alloc(0), info, 44));
  const decipher = createDecipheriv('chacha20-poly1305', okm.subarray(0, 32), okm.subarray(32, 44), { authTagLength: 16 });
  decipher.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(1120, -16)), decipher.final()]);
  return { ss, okm, plain };
}

function unpadNode(padded: Buffer): unknown {
  const len = padded.readUInt32BE(0);
  expect(padded.subarray(4 + len).every((b) => b === 0)).toBe(true);
  return JSON.parse(padded.subarray(4, 4 + len).toString('utf8'));
}

const officeSeed = b64(vectors.keys.office_seed);

describe('node:crypto: HS1', () => {
  it('klucze publiczne z seedów (PKCS#8 seed) = wektory', () => {
    for (const name of ['worker', 'selftest', 'other'] as const) {
      const secret = b64(vectors.keys[`${name}_hs1_secret`]);
      const ed = createPrivateKey({ key: der(ED25519_PKCS8, secret.subarray(0, 32)), format: 'der', type: 'pkcs8' });
      const mldsa = createPrivateKey({ key: der(MLDSA65_PKCS8_SEED, secret.subarray(32)), format: 'der', type: 'pkcs8' });
      const pk = Buffer.concat([rawPublic(createPublicKey(ed), 32), rawPublic(createPublicKey(mldsa), 1952)]);
      expect(pk.toString('base64')).toBe(vectors.keys[`${name}_hs1_public`]);
      expect(createHash('sha256').update(pk).digest('hex').slice(0, 16)).toBe(vectors.keys[`${name}_kid`]);
    }
  });

  it('przypadki hs1: składniki osobno zgodne z etykietą', () => {
    const msg = b64(vectors.hs1.message);
    const expected: Record<string, { ed: boolean; mldsa: boolean }> = {
      valid: { ed: true, mldsa: true },
      ed25519_only_valid: { ed: true, mldsa: false },
      mldsa_only_valid: { ed: false, mldsa: true },
      other_key: { ed: false, mldsa: false },
    };
    for (const c of vectors.hs1.cases) {
      expect({ label: c.label, ...hs1VerifyNode(b64(c.public), msg, b64(c.sig)) }).toEqual({ label: c.label, ...expected[c.label] });
    }
  });

  it('podpis koperty i żądania selftest weryfikuje node:crypto', () => {
    for (const env of [vectors.submission.envelope_b64, vectors.selftest.envelope_b64].map(b64)) {
      const signed = Buffer.concat([Buffer.from('legatto-forms-v2\0'), env.subarray(0, 30), env.subarray(3403)]);
      expect(hs1VerifyNode(b64(vectors.keys.worker_hs1_public), signed, env.subarray(30, 3403))).toEqual({ ed: true, mldsa: true });
    }
    const req = vectors.selftest.request;
    const signed = Buffer.concat([
      Buffer.from(`legatto-selftest-v2\0${req.ts}\0${req.nonce}\0`),
      createHash('sha256').update(b64(req.ct)).digest(),
    ]);
    expect(hs1VerifyNode(b64(vectors.keys.selftest_hs1_public), signed, b64(req.sig))).toEqual({ ed: true, mldsa: true });
  });

  it('interop: podpis HS1 złożony przez node:crypto przyjmuje pakiet', () => {
    const secret = b64(vectors.keys.worker_hs1_secret);
    const ed = createPrivateKey({ key: der(ED25519_PKCS8, secret.subarray(0, 32)), format: 'der', type: 'pkcs8' });
    const mldsa = createPrivateKey({ key: der(MLDSA65_PKCS8_SEED, secret.subarray(32)), format: 'der', type: 'pkcs8' });
    const msg = Buffer.from('node:crypto → @noble');
    const sig = Buffer.concat([sign(null, msg, ed), sign(null, msg, mldsa)]);
    expect(sig.length).toBe(3373);
    expect(hs1Verify(b64(vectors.keys.worker_hs1_public), msg, sig)).toBe(true);
    // Kontekst ML-DSA ≠ "" (np. namespace wydań) nie może przejść jako HS1.
    const withContext = { key: mldsa, context: Buffer.from('legatto-release') } as SignKeyObjectInput;
    const ctxSig = Buffer.concat([sign(null, msg, ed), sign(null, msg, withContext)]);
    expect(hs1Verify(b64(vectors.keys.worker_hs1_public), msg, ctxSig)).toBe(false);
  });
});

describe('node:crypto: XS1 / X-Wing', () => {
  it('klucz publiczny biura z seeda = wektor', () => {
    expect(xwingKeys(officeSeed).publicKey.toString('base64')).toBe(vectors.keys.office_public);
  });

  it('wektory xs1: ct_X = X25519(kem_rand[32..64]), sekret X-Wing, okm i otwarcie', () => {
    for (const v of vectors.xs1) {
      const ephemeral = createPrivateKey({ key: der(X25519_PKCS8, b64(v.kem_rand).subarray(32, 64)), format: 'der', type: 'pkcs8' });
      expect(rawPublic(createPublicKey(ephemeral), 32).toString('hex')).toBe(b64(v.sealed).subarray(1088, 1120).toString('hex'));
      const { ss, okm, plain } = xs1OpenNode(b64(v.sealed), officeSeed, v.slot);
      expect(ss.toString('base64')).toBe(v.shared_secret);
      expect(okm.toString('base64')).toBe(v.okm);
      expect(plain.toString('base64')).toBe(v.message);
    }
  });

  it('koperty: meta (slot meta) i formularz (slot form) otwiera node:crypto', () => {
    for (const [section, env] of [
      [vectors.submission, b64(vectors.submission.envelope_b64)],
      [vectors.selftest, b64(vectors.selftest.envelope_b64)],
    ] as const) {
      expect(unpadNode(xs1OpenNode(env.subarray(3403, 5051), officeSeed, 'meta').plain)).toEqual(section.meta);
      expect(unpadNode(xs1OpenNode(env.subarray(5051), officeSeed, 'form').plain)).toEqual(section.plaintext);
      expect(() => xs1OpenNode(env.subarray(5051), officeSeed, 'meta')).toThrow();
    }
  });

  it('interop: szyfrogram XS1 złożony przez node:crypto (encapsulate) otwiera pakiet', () => {
    const keys = xwingKeys(officeSeed);
    const pkM = createPublicKey(keys.mlkem);
    const { sharedKey: ssM, ciphertext: ctM } = encapsulate(pkM);
    const eph = createPrivateKey({ key: der(X25519_PKCS8, Buffer.alloc(32, 7)), format: 'der', type: 'pkcs8' });
    const ctX = rawPublic(createPublicKey(eph), 32);
    const ssX = diffieHellman({ privateKey: eph, publicKey: createPublicKey({ key: der(X25519_SPKI, keys.pkX), format: 'der', type: 'spki' }) });
    const ss = createHash('sha3-256').update(Buffer.concat([ssM, ssX, ctX, keys.pkX, XWING_LABEL])).digest();
    const kid = createHash('sha256').update(keys.publicKey).digest().subarray(0, 8);
    const okm = Buffer.from(hkdfSync('sha256', ss, Buffer.alloc(0), Buffer.concat([Buffer.from('legatto-forms-v2 seal\0form\0'), kid]), 44));
    const cipher = createCipheriv('chacha20-poly1305', okm.subarray(0, 32), okm.subarray(32, 44), { authTagLength: 16 });
    const body = Buffer.concat([cipher.update(Buffer.from('z node:crypto')), cipher.final(), cipher.getAuthTag()]);
    const sealed = Buffer.concat([ctM, ctX, body]);
    expect(Buffer.from(sealOpen(sealed, officeSeed, SLOT_FORM)).toString()).toBe('z node:crypto');
  });
});
