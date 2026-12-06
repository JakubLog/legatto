import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import vectors from './vectors.json';
import { generateVectors } from './generate-vectors';
import {
  buildEnvelope,
  buildSelftestRequest,
  buildSubmitRequest,
  ENVELOPE_CT_OFFSET,
  ENVELOPE_HEADER_SIZE,
  ENVELOPE_SIZE,
  EnvelopeRejected,
  FORM_CT_SIZE,
  FORM_PLAINTEXT_SIZE,
  formKeyPublic,
  formKeyRandomSecret,
  fromBase64,
  fromHex,
  hs1PublicKey,
  hs1PublicKeyWellFormed,
  hs1RandomSecret,
  hs1Sign,
  hs1Verify,
  KIND_SELFTEST,
  KIND_SUBMISSION,
  keyId,
  MAX_BODY_BYTES,
  openEnvelope,
  pad,
  parseEnvelope,
  parseFormKey,
  plainTextProblem,
  seal,
  sealOpen,
  selftestSignedBytes,
  SLOT_FORM,
  SLOT_META,
  submissionFormSchema,
  toBase64,
  unpad,
  verifyEnvelopeSignature,
  XWING_CT_SIZE,
  type EnvelopeError,
  type EnvelopeMeta,
  type SealSlot,
  type SubmissionForm,
  type SubmissionPlaintext,
} from '../src/index';

/** sha256 pliku test/vectors.json; ta sama stała w legatto-node (tests/publicsite, kopia bajt w bajt). */
const LGF2_VECTORS_SHA256 = '01aac656f0b859d0011f9673e411b9375d7b3958aeef5b3e4d1fc1d98012aa73';

const officeSeed = fromBase64(vectors.keys.office_seed);
const officePublic = fromBase64(vectors.keys.office_public);
const workerSecret = fromBase64(vectors.keys.worker_hs1_secret);
const workerPublic = fromBase64(vectors.keys.worker_hs1_public);
const signers = new Map([[vectors.keys.worker_kid, workerPublic]]);
const officeKeys = new Map([[vectors.keys.office_kid, officeSeed]]);
const meta = vectors.submission.meta as EnvelopeMeta;
const envelopeBytes = fromBase64(vectors.submission.envelope_b64);

function rejectionReason(fn: () => unknown): EnvelopeError {
  try {
    fn();
  } catch (err) {
    if (err instanceof EnvelopeRejected) return err.reason;
    throw err;
  }
  throw new Error('oczekiwano odrzucenia');
}

/** Pełny przebieg odbiorcy (kolejność z SPEC.md): rozbiór → podpis → deszyfracja. */
function receive(bytes: Uint8Array) {
  const parts = parseEnvelope(bytes);
  verifyEnvelopeSignature(parts, signers);
  return openEnvelope(parts, officeKeys);
}

describe('wektory LGF2', () => {
  const file = readFileSync(new URL('./vectors.json', import.meta.url));

  it('regeneracja daje identyczny plik; sha256 = LGF2_VECTORS_SHA256', () => {
    expect(generateVectors()).toBe(file.toString('utf8'));
    expect(createHash('sha256').update(file).digest('hex')).toBe(LGF2_VECTORS_SHA256);
  });

  it('rozmiary zgodne ze SPEC.md §2.1', () => {
    expect(vectors.sizes).toEqual({
      envelope: 30_763,
      header: 30,
      meta_offset: 3403,
      ct_offset: 5051,
      meta_ct: 1648,
      ct: 25_712,
      seal_overhead: 1136,
      xwing_public: 1216,
      xwing_ct: 1120,
      hs1_secret: 64,
      hs1_public: 1984,
      hs1_sig: 3373,
      max_body_bytes: 49_152,
    });
  });

  it('kid = SHA-256(pk)[0..8]; form_key i linia pliku klucza biura', () => {
    expect(keyId(officePublic)).toBe(vectors.keys.office_kid);
    expect(toBase64(formKeyPublic(officeSeed))).toBe(vectors.keys.office_public);
    expect(toBase64(hs1PublicKey(workerSecret))).toBe(vectors.keys.worker_hs1_public);
    expect(keyId(workerPublic)).toBe(vectors.keys.worker_kid);
    expect(parseFormKey(vectors.form_key)).toEqual({ kid: vectors.keys.office_kid, publicKey: officePublic });
    expect(vectors.keys.office_key_line).toBe(`${vectors.keys.office_kid} ${vectors.keys.office_seed}`);
  });
});

describe('pad/unpad', () => {
  it('zgodne z wektorem i odrzuca złe dopełnienie', () => {
    const padded = pad(new TextEncoder().encode(vectors.pad.input), vectors.pad.size);
    expect(toBase64(padded)).toBe(vectors.pad.output);
    expect(new TextDecoder().decode(unpad(padded, 16))).toBe('abc');
    const bad = padded.slice();
    bad[15] = 1;
    expect(() => unpad(bad, 16)).toThrow();
    expect(() => pad(new Uint8Array(13), 16)).toThrow();
  });
});

describe('HS1 (Ed25519 ‖ ML-DSA-65)', () => {
  const message = fromBase64(vectors.hs1.message);

  it('wektory: poprawny przyjęty; tylko-Ed, tylko-ML-DSA, inny klucz odrzucone', () => {
    const results = Object.fromEntries(
      vectors.hs1.cases.map((c) => [c.label, hs1Verify(fromBase64(c.public), message, fromBase64(c.sig))]),
    );
    expect(results).toEqual(Object.fromEntries(vectors.hs1.cases.map((c) => [c.label, c.ok])));
    expect(results.valid).toBe(true);
  });

  it('podpis deterministyczny odtwarza wektor; domyślny (hedged) jest inny, ale poprawny', () => {
    const det = hs1Sign(workerSecret, message, { deterministic: true });
    expect(toBase64(det)).toBe(vectors.hs1.cases[0].sig);
    const hedged = hs1Sign(workerSecret, message);
    expect(toBase64(hedged)).not.toBe(toBase64(det));
    expect(toBase64(hedged.subarray(0, 64))).toBe(toBase64(det.subarray(0, 64)));
    expect(hs1Verify(workerPublic, message, hedged)).toBe(true);
  });

  it('nie rzuca: złe długości, inny komunikat, S + L (Ed25519 ścisły)', () => {
    const sig = fromBase64(vectors.hs1.cases[0].sig);
    expect(hs1Verify(workerPublic, message, sig.subarray(1))).toBe(false);
    expect(hs1Verify(workerPublic.subarray(1), message, sig)).toBe(false);
    expect(hs1Verify(workerPublic, new Uint8Array([...message, 0]), sig)).toBe(false);
    // S' = S + L: ta sama reszta mod L, odrzucana przez RFC 8032 (S < L).
    const L = 2n ** 252n + 27742317777372353535851937790883648493n;
    const s = sig.subarray(32, 64).reduceRight((acc, b) => (acc << 8n) | BigInt(b), 0n);
    const malleable = sig.slice();
    let v = s + L;
    for (let i = 32; i < 64; i++, v >>= 8n) malleable[i] = Number(v & 0xffn);
    expect(v).toBe(0n);
    expect(hs1Verify(workerPublic, message, malleable)).toBe(false);
  });

  it('klucze signers.d: niekanoniczny i małego rzędu punkt Ed25519 odrzucone', () => {
    expect(hs1PublicKeyWellFormed(workerPublic)).toBe(true);
    const identity = workerPublic.slice();
    identity.set(fromHex('01'.padEnd(64, '0')), 0);
    expect(hs1PublicKeyWellFormed(identity)).toBe(false);
    const nonCanonical = workerPublic.slice();
    nonCanonical.set(fromHex(`ed${'ff'.repeat(30)}7f`), 0); // y = p (≡ 0)
    expect(hs1PublicKeyWellFormed(nonCanonical)).toBe(false);
    expect(hs1PublicKeyWellFormed(workerPublic.subarray(0, 1983))).toBe(false);
  });

  it('losowy klucz: round-trip', () => {
    const secret = hs1RandomSecret();
    const sig = hs1Sign(secret, message);
    expect(sig.length).toBe(3373);
    expect(hs1Verify(hs1PublicKey(secret), message, sig)).toBe(true);
    expect(hs1Verify(workerPublic, message, sig)).toBe(false);
  });
});

describe('XS1 (X-Wing → HKDF-SHA256 → ChaCha20-Poly1305)', () => {
  it('wektory: deterministyczny seal obu slotów i otwarcie', () => {
    for (const v of vectors.xs1) {
      const slot = v.slot as SealSlot;
      expect(toBase64(seal(fromBase64(v.message), officePublic, slot, fromBase64(v.kem_rand)))).toBe(v.sealed);
      expect(toBase64(sealOpen(fromBase64(v.sealed), officeSeed, slot))).toBe(v.message);
    }
    const [form, metaSlot] = vectors.xs1.map((v) => fromBase64(v.sealed));
    // Ta sama losowość: ct_kem równe, część AEAD różna (slot w info HKDF).
    expect(toBase64(form.subarray(0, XWING_CT_SIZE))).toBe(toBase64(metaSlot.subarray(0, XWING_CT_SIZE)));
    expect(toBase64(form.subarray(XWING_CT_SIZE))).not.toBe(toBase64(metaSlot.subarray(XWING_CT_SIZE)));
  });

  it('odrzuca zły slot, zły klucz i zmieniony bajt w ct_kem i w AEAD', () => {
    const sealed = fromBase64(vectors.xs1[0].sealed);
    expect(() => sealOpen(sealed, officeSeed, SLOT_META)).toThrow();
    expect(() => sealOpen(sealed, formKeyRandomSecret(), SLOT_FORM)).toThrow();
    for (const offset of [0, XWING_CT_SIZE - 1, XWING_CT_SIZE, sealed.length - 1]) {
      const tampered = sealed.slice();
      tampered[offset] ^= 1;
      expect(() => sealOpen(tampered, officeSeed, SLOT_FORM)).toThrow();
    }
    expect(() => sealOpen(sealed.subarray(0, 1135), officeSeed, SLOT_FORM)).toThrow();
  });

  it('losowy klucz: round-trip, narzut 1136 B, różne szyfrogramy dla tej samej treści', () => {
    const secret = formKeyRandomSecret();
    const pub = formKeyPublic(secret);
    const msg = new TextEncoder().encode('treść zgłoszenia');
    const a = seal(msg, pub, SLOT_FORM);
    const b = seal(msg, pub, SLOT_FORM);
    expect(a.length).toBe(msg.length + 1136);
    expect(toBase64(a)).not.toBe(toBase64(b));
    expect(new TextDecoder().decode(sealOpen(a, secret, SLOT_FORM))).toBe('treść zgłoszenia');
    expect(() => seal(msg, pub.subarray(1), SLOT_FORM)).toThrow();
  });
});

describe('schemat formularza (czysty tekst)', () => {
  const base = vectors.submission.plaintext.form as SubmissionForm;

  it('przyjmuje poprawny formularz i normalizuje do NFC', () => {
    const parsed = submissionFormSchema.parse({ ...base, title: '  Zgłoszenie e\u0301  ' });
    expect(parsed.title).toBe('Zgłoszenie é');
  });

  it('odrzuca znaki sterujące, bidi, BOM i nową linię w polach jednoliniowych', () => {
    expect(submissionFormSchema.safeParse({ ...base, reporter_name: 'Jan\u202eTest' }).success).toBe(false);
    expect(submissionFormSchema.safeParse({ ...base, title: 'Tytuł\nzłamany' }).success).toBe(false);
    expect(submissionFormSchema.safeParse({ ...base, title: 'Tytuł\ufeff zgłoszenia' }).success).toBe(false);
    expect(submissionFormSchema.safeParse({ ...base, description: `${'a'.repeat(30)}\u0007` }).success).toBe(false);
    expect(submissionFormSchema.safeParse({ ...base, description: `${'a'.repeat(30)}\n\tdalej` }).success).toBe(true);
    expect(plainTextProblem('x\ud800y', true)).not.toBeNull();
  });

  it('granice długości i wymagany kontakt', () => {
    expect(submissionFormSchema.safeParse({ ...base, title: 'abcd' }).success).toBe(false);
    expect(submissionFormSchema.safeParse({ ...base, title: 'a'.repeat(201) }).success).toBe(false);
    expect(submissionFormSchema.safeParse({ ...base, description: 'a'.repeat(5001) }).success).toBe(false);
    expect(submissionFormSchema.safeParse({ ...base, reporter_email: null, reporter_phone: null }).success).toBe(false);
    expect(submissionFormSchema.safeParse({ ...base, reporter_email: null, reporter_phone: '+48 600 000 000' }).success).toBe(true);
    expect(submissionFormSchema.safeParse({ ...base, powiat_id: 1.5 }).success).toBe(false);
    expect(submissionFormSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
  });

  it('najdłuższy dopuszczalny formularz mieści się w dopełnieniu; body /api/submit v2', () => {
    const longest: SubmissionPlaintext = {
      ...(vectors.submission.plaintext as SubmissionPlaintext & { kind: 'submission' }),
      form: {
        ...base,
        reporter_name: '\u{10FFFF}'.repeat(50),
        reporter_email: `${'a'.repeat(240)}@example.pl`,
        reporter_phone: '+'.padEnd(20, '1'),
        title: 'ł'.repeat(200),
        description: '\u{1F600}'.repeat(2500),
      },
    };
    const { request, ref } = buildSubmitRequest(longest, parseFormKey(vectors.form_key), 't', '');
    expect(request).toMatchObject({ v: 2, kid: vectors.keys.office_kid, turnstile: 't', hp: '' });
    expect(request.ct.length).toBe(34_284);
    const ct = fromBase64(request.ct);
    expect(ct.length).toBe(FORM_CT_SIZE);
    expect(ref).toBe(createHash('sha256').update(ct).digest('hex').slice(0, 8));
    const opened = JSON.parse(new TextDecoder().decode(unpad(sealOpen(ct, officeSeed, SLOT_FORM), FORM_PLAINTEXT_SIZE)));
    expect(opened.form.title).toBe('ł'.repeat(200));
    expect(opened.form.description).toBe('\u{1F600}'.repeat(2500));
  });
});

describe('koperta LGF2', () => {
  it('wektor submission: rozmiar, podpis, deszyfracja, treść, ref', () => {
    expect(envelopeBytes.length).toBe(ENVELOPE_SIZE);
    const parts = parseEnvelope(envelopeBytes);
    expect(parts).toMatchObject({
      kind: KIND_SUBMISSION,
      officeKid: vectors.keys.office_kid,
      signerKid: vectors.keys.worker_kid,
      receivedAt: Date.parse('2026-11-21T12:00:01.000Z'),
    });
    const opened = receive(envelopeBytes);
    expect(opened.frame).toEqual(vectors.submission.plaintext);
    expect(opened.invalid).toBeNull();
    expect(opened.meta).toEqual(vectors.submission.meta);
    expect(opened.ref).toBe(vectors.submission.ref);
  });

  it('buildEnvelope odtwarza wektor bajt w bajt (Worker referencyjny)', () => {
    const rebuilt = buildEnvelope({
      kind: KIND_SUBMISSION,
      officePublic,
      signerSecret: workerSecret,
      receivedAt: Date.parse('2026-11-21T12:00:01.000Z'),
      meta,
      ct: envelopeBytes.subarray(ENVELOPE_CT_OFFSET),
      metaKemRand: fromBase64(vectors.submission.meta_kem_rand),
      deterministic: true,
    });
    expect(toBase64(rebuilt)).toBe(vectors.submission.envelope_b64);
  });

  it('wektor selftest: koperta i żądanie /api/selftest podpisane HS1 klucza selftest', () => {
    const selftestBytes = fromBase64(vectors.selftest.envelope_b64);
    expect(parseEnvelope(selftestBytes).kind).toBe(KIND_SELFTEST);
    const opened = receive(selftestBytes);
    expect(opened.frame).toEqual(vectors.selftest.plaintext);
    expect(opened.ref).toBe(vectors.selftest.ref);
    const req = vectors.selftest.request;
    expect(req).toMatchObject({ v: 2, kid: vectors.keys.office_kid });
    expect(req.sig.length).toBe(4500);
    expect(JSON.stringify(req).length).toBeLessThan(MAX_BODY_BYTES);
    expect(toBase64(selftestBytes.subarray(ENVELOPE_CT_OFFSET))).toBe(req.ct);
    const signed = selftestSignedBytes(req.ts, req.nonce, fromBase64(req.ct));
    const selftestPublic = fromBase64(vectors.keys.selftest_hs1_public);
    expect(hs1Verify(selftestPublic, signed, fromBase64(req.sig))).toBe(true);
    expect(hs1Verify(workerPublic, signed, fromBase64(req.sig))).toBe(false);
    const rebuilt = buildSelftestRequest(
      fromBase64(req.ct),
      req.kid,
      fromBase64(vectors.keys.selftest_hs1_secret),
      req.ts,
      req.nonce,
      { deterministic: true },
    );
    expect(rebuilt).toEqual(req);
  });

  it('wszystkie negatywy z wektorów odrzucone z właściwym powodem', () => {
    expect(vectors.negatives.length).toBeGreaterThan(20);
    for (const n of vectors.negatives) {
      let bytes: Uint8Array;
      if (n.envelope_b64) bytes = fromBase64(n.envelope_b64);
      else if (n.truncate !== undefined) bytes = envelopeBytes.subarray(0, n.truncate);
      else if (n.append !== undefined) bytes = new Uint8Array([...envelopeBytes, ...new Uint8Array(n.append)]);
      else {
        bytes = envelopeBytes.slice();
        for (const p of n.patch ?? []) {
          if ('xor' in p) bytes[p.offset] ^= p.xor;
          else bytes.set(fromHex(p.hex), p.offset);
        }
      }
      expect({ label: n.label, reason: rejectionReason(() => receive(bytes)) }).toEqual({ label: n.label, reason: n.error });
    }
  });

  it('negatywy pokrywają każde pole koperty (pierwszy bajt pola)', () => {
    const fieldStarts = [0, 4, 5, 6, 14, 22, ENVELOPE_HEADER_SIZE, ENVELOPE_HEADER_SIZE + 64, 3403, 3403 + XWING_CT_SIZE, 5051, 5051 + XWING_CT_SIZE];
    const patched = new Set(vectors.negatives.flatMap((n) => (n.patch ?? []).map((p) => p.offset)));
    expect(fieldStarts.filter((o) => !patched.has(o))).toEqual([]);
  });

  it('nieznany klucz biura, deszyfracja innym kluczem, koperta dla innego biura', () => {
    const parts = parseEnvelope(envelopeBytes);
    expect(rejectionReason(() => openEnvelope(parts, new Map()))).toBe('unknown_office_kid');
    expect(rejectionReason(() => openEnvelope(parts, new Map([[parts.officeKid, formKeyRandomSecret()]])))).toBe('decrypt_failed');
    const otherSeed = formKeyRandomSecret();
    const otherPublic = formKeyPublic(otherSeed);
    const plaintext = vectors.submission.plaintext as SubmissionPlaintext;
    const ct = buildSubmitRequest(plaintext, { kid: keyId(otherPublic), publicKey: otherPublic }, 't', '').request.ct;
    const foreign = buildEnvelope({ kind: KIND_SUBMISSION, officePublic: otherPublic, signerSecret: workerSecret, receivedAt: 1, meta, ct: fromBase64(ct) });
    expect(rejectionReason(() => receive(foreign))).toBe('unknown_office_kid');
    expect(openEnvelope(parseEnvelope(foreign), new Map([[keyId(otherPublic), otherSeed]])).frame).toEqual(plaintext);
  });

  it('nieznany sygnatariusz (inny klucz HS1) = unknown_signer; podpis innym kluczem pod kid Workera = bad_signature', () => {
    const otherSecret = fromBase64(vectors.keys.other_hs1_secret);
    const ct = envelopeBytes.subarray(ENVELOPE_CT_OFFSET);
    const byOther = buildEnvelope({ kind: KIND_SUBMISSION, officePublic, signerSecret: otherSecret, receivedAt: 1, meta, ct });
    expect(parseEnvelope(byOther).signerKid).toBe(vectors.keys.other_kid);
    expect(rejectionReason(() => receive(byOther))).toBe('unknown_signer');
    const forged = byOther.slice();
    forged.set(fromHex(vectors.keys.worker_kid), 14);
    expect(rejectionReason(() => receive(forged))).toBe('bad_signature');
  });

  it('niepoprawna treść formularza = invalid (nie kwarantanna); niezgodny rodzaj = bad_plaintext', () => {
    const plaintext = { ...vectors.submission.plaintext, form: { ...vectors.submission.plaintext.form, title: 'abc' } };
    const ct = seal(pad(new TextEncoder().encode(JSON.stringify(plaintext)), FORM_PLAINTEXT_SIZE), officePublic, SLOT_FORM);
    const env = buildEnvelope({ kind: KIND_SUBMISSION, officePublic, signerSecret: workerSecret, receivedAt: 1, meta, ct });
    const opened = receive(env);
    expect(opened.form).toBeNull();
    expect(opened.invalid).toBe('title');

    const selftestCt = fromBase64(vectors.selftest.request.ct);
    const mixed = buildEnvelope({ kind: KIND_SUBMISSION, officePublic, signerSecret: workerSecret, receivedAt: 1, meta, ct: selftestCt });
    expect(rejectionReason(() => receive(mixed))).toBe('bad_plaintext');
  });

  it('parseFormKey: v2 X-Wing; stary format LGF1, zły kid, zły alg i zła długość odrzucone', () => {
    const key = vectors.form_key;
    expect(parseFormKey(key).kid).toBe(vectors.keys.office_kid);
    expect(() => parseFormKey({ ...key, kid: '0'.repeat(16) })).toThrow();
    expect(() => parseFormKey({ ...key, alg: 'x25519' })).toThrow();
    expect(() => parseFormKey({ ...key, v: 1 })).toThrow();
    expect(() => parseFormKey({ v: 1, kid: key.kid, x25519: toBase64(officePublic.subarray(0, 32)) })).toThrow();
    expect(() => parseFormKey({ ...key, pub: toBase64(officePublic.subarray(0, 1215)) })).toThrow();
  });
});
