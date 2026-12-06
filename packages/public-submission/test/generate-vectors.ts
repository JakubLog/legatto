// Generator test/vectors.json (LGF2, deterministyczne klucze testowe, NIE produkcyjne). SPEC.md §Wektory.
// Uruchomienie (z katalogu repo):
//   pnpm exec esbuild packages/public-submission/test/generate-vectors.ts --bundle --platform=node \
//     --format=esm --outfile=/tmp/gen-vectors.mjs && node /tmp/gen-vectors.mjs \
//     > packages/public-submission/test/vectors.json
// Determinizm: seedy sha256("legatto-test-vector:" + etykieta), jawna losowość X-Wing (64 B),
// ML-DSA bez losowości (rnd = 0^32). Test public-submission.test.ts sprawdza, że regeneracja daje
// identyczny plik.

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  buildEnvelope,
  buildSelftestRequest,
  ENVELOPE_CT_OFFSET,
  ENVELOPE_HEADER_SIZE,
  ENVELOPE_META_OFFSET,
  ENVELOPE_SIG_CONTEXT,
  ENVELOPE_SIZE,
  type EnvelopeError,
  encryptPlaintext,
  FORM_CT_SIZE,
  FORM_PLAINTEXT_SIZE,
  formKeyPublic,
  HS1_PUBLIC_SIZE,
  HS1_SECRET_SIZE,
  hs1PublicKey,
  hs1Sign,
  keyId,
  KIND_SELFTEST,
  KIND_SUBMISSION,
  MAX_BODY_BYTES,
  META_CT_SIZE,
  pad,
  seal,
  SEAL_OVERHEAD,
  sealKeyMaterial,
  SLOT_FORM,
  SLOT_META,
  submissionRef,
  toBase64,
  toHex,
  XWING_CT_SIZE,
  XWING_PUBLIC_SIZE,
  type EnvelopeMeta,
  type SealSlot,
  type SubmissionPlaintext,
} from '../src/index';
import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';

const text = (s: string) => new TextEncoder().encode(s);
const seed = (label: string) => sha256(text(`legatto-test-vector:${label}`));
const rand64 = (label: string) => new Uint8Array([...seed(`${label}/0`), ...seed(`${label}/1`)]);
const hs1Secret = (name: string) => new Uint8Array([...seed(`${name}-hs1-ed25519`), ...seed(`${name}-hs1-ml-dsa-65`)]);

/** Etap, na którym odbiorca odrzuca kopertę (bramka hosta sprawdza parse, signer, signature). */
type Stage = 'parse' | 'signer' | 'signature' | 'open';

interface Negative {
  label: string;
  /** Zmiany na kopercie submission: XOR bajtu albo nadpisanie hex od offsetu. */
  patch?: ({ offset: number; xor: number } | { offset: number; hex: string })[];
  /** Długość po obcięciu koperty submission. */
  truncate?: number;
  /** Liczba bajtów 0x00 dopisanych na końcu koperty submission. */
  append?: number;
  /** Cała koperta (gdy negatyw wymaga innego składania). */
  envelope_b64?: string;
  error: EnvelopeError;
  stage: Stage;
}

export function generateVectors(): string {
  const officeSeed = seed('office-xwing');
  const officePublic = formKeyPublic(officeSeed);
  const officeKid = keyId(officePublic);
  const workerSecret = hs1Secret('worker');
  const workerPublic = hs1PublicKey(workerSecret);
  const selftestSecret = hs1Secret('selftest');
  const selftestPublic = hs1PublicKey(selftestSecret);
  const otherSecret = hs1Secret('other');
  const otherPublic = hs1PublicKey(otherSecret);

  // HS1: komunikat, podpis poprawny i trzy negatywy.
  const hs1Message = text('legatto HS1 test vector');
  const hs1Other = text('legatto HS1 other message');
  const valid = hs1Sign(workerSecret, hs1Message, { deterministic: true });
  const validOther = hs1Sign(workerSecret, hs1Other, { deterministic: true });
  const hs1 = {
    message: toBase64(hs1Message),
    cases: [
      { label: 'valid', public: toBase64(workerPublic), sig: toBase64(valid), ok: true },
      {
        label: 'ed25519_only_valid',
        public: toBase64(workerPublic),
        sig: toBase64(new Uint8Array([...valid.subarray(0, 64), ...validOther.subarray(64)])),
        ok: false,
      },
      {
        label: 'mldsa_only_valid',
        public: toBase64(workerPublic),
        sig: toBase64(new Uint8Array([...validOther.subarray(0, 64), ...valid.subarray(64)])),
        ok: false,
      },
      {
        label: 'other_key',
        public: toBase64(workerPublic),
        sig: toBase64(hs1Sign(otherSecret, hs1Message, { deterministic: true })),
        ok: false,
      },
    ],
  };

  // XS1: ten sam komunikat i ta sama losowość w obu slotach (ct_kem równe, AEAD różne).
  const xs1Message = text('Legatto XS1');
  const xs1Rand = rand64('xs1');
  const xs1 = ([SLOT_FORM, SLOT_META] as SealSlot[]).map((slot) => {
    const { sharedSecret } = xwing.encapsulate(officePublic, xs1Rand);
    return {
      slot,
      kem_rand: toBase64(xs1Rand),
      message: toBase64(xs1Message),
      shared_secret: toBase64(sharedSecret),
      okm: toBase64(sealKeyMaterial(sharedSecret, slot, officePublic)),
      sealed: toBase64(seal(xs1Message, officePublic, slot, xs1Rand)),
    };
  });

  const submission: SubmissionPlaintext = {
    v: 1,
    id: '6f1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
    ts: '2026-11-21T12:00:00.000Z',
    kind: 'submission',
    site: 'jan-kowalski.pl',
    form: {
      reporter_name: 'Jan Testowy',
      reporter_email: 'jan@example.pl',
      reporter_phone: null,
      powiat_id: 1,
      gmina_id: null,
      category_id: 3,
      title: 'Dziura w drodze gminnej',
      description: 'Na drodze przy szkole jest głęboka dziura.\nProszę o interwencję.',
      rodo_consent: true,
      consent_newsletter: false,
      consent_contacts_db: false,
    },
  };
  const selftest: SubmissionPlaintext = {
    v: 1,
    id: '0b5a3c1e-2d4f-4a6b-9c8d-7e6f5a4b3c2d',
    ts: '2026-11-21T12:00:00.000Z',
    kind: 'selftest',
    site: 'jan-kowalski.pl',
    form: null,
    marker: '0123456789abcdef0123456789abcdef',
    mode: 'ping',
  };
  const meta: EnvelopeMeta = { v: 1, ip_hash: 'a'.repeat(64), ua: 'Mozilla/5.0', turnstile_ts: '2026-11-21T12:00:00.000Z', release: '1.0.0' };
  const selftestMeta: EnvelopeMeta = { v: 1, ip_hash: '0'.repeat(64), ua: 'selftest', turnstile_ts: null, release: '1.0.0' };
  const receivedAt = Date.parse('2026-11-21T12:00:01.000Z');

  const submissionRand = { form: rand64('submission-form'), meta: rand64('submission-meta') };
  const submissionCt = encryptPlaintext(submission, officePublic, submissionRand.form);
  const envelope = buildEnvelope({
    kind: KIND_SUBMISSION,
    officePublic,
    signerSecret: workerSecret,
    receivedAt,
    meta,
    ct: submissionCt,
    metaKemRand: submissionRand.meta,
    deterministic: true,
  });

  const selftestRand = { form: rand64('selftest-form'), meta: rand64('selftest-meta') };
  const selftestCt = encryptPlaintext(selftest, officePublic, selftestRand.form);
  const selftestRequest = buildSelftestRequest(
    selftestCt,
    officeKid,
    selftestSecret,
    '2026-11-21T12:00:00.000Z',
    'fedcba9876543210fedcba9876543210',
    { deterministic: true },
  );
  const selftestEnvelope = buildEnvelope({
    kind: KIND_SELFTEST,
    officePublic,
    signerSecret: workerSecret,
    receivedAt,
    meta: selftestMeta,
    ct: selftestCt,
    metaKemRand: selftestRand.meta,
    deterministic: true,
  });

  // Zamiana slotów: meta zaszyfrowane slotem „form”, formularz slotem „meta”; podpis poprawny.
  const swapped = buildEnvelope({
    kind: KIND_SUBMISSION,
    officePublic,
    signerSecret: workerSecret,
    receivedAt,
    meta,
    ct: seal(pad(text(JSON.stringify(submission)), FORM_PLAINTEXT_SIZE), officePublic, SLOT_META, submissionRand.form),
    metaKemRand: submissionRand.meta,
    metaSlot: SLOT_FORM,
    deterministic: true,
  });

  const fields: { name: string; start: number; end: number; error: EnvelopeError; stage: Stage }[] = [
    { name: 'magic', start: 0, end: 4, error: 'bad_magic', stage: 'parse' },
    { name: 'version', start: 4, end: 5, error: 'bad_version', stage: 'parse' },
    { name: 'kind', start: 5, end: 6, error: 'bad_kind', stage: 'parse' },
    { name: 'office_kid', start: 6, end: 14, error: 'bad_signature', stage: 'signature' },
    { name: 'signer_kid', start: 14, end: 22, error: 'unknown_signer', stage: 'signer' },
    { name: 'received_at', start: 22, end: ENVELOPE_HEADER_SIZE, error: 'bad_signature', stage: 'signature' },
    { name: 'sig_ed25519', start: ENVELOPE_HEADER_SIZE, end: ENVELOPE_HEADER_SIZE + 64, error: 'bad_signature', stage: 'signature' },
    { name: 'sig_mldsa65', start: ENVELOPE_HEADER_SIZE + 64, end: ENVELOPE_META_OFFSET, error: 'bad_signature', stage: 'signature' },
    { name: 'meta_ct_kem', start: ENVELOPE_META_OFFSET, end: ENVELOPE_META_OFFSET + XWING_CT_SIZE, error: 'bad_signature', stage: 'signature' },
    { name: 'meta_ct_aead', start: ENVELOPE_META_OFFSET + XWING_CT_SIZE, end: ENVELOPE_CT_OFFSET, error: 'bad_signature', stage: 'signature' },
    { name: 'ct_kem', start: ENVELOPE_CT_OFFSET, end: ENVELOPE_CT_OFFSET + XWING_CT_SIZE, error: 'bad_signature', stage: 'signature' },
    { name: 'ct_aead', start: ENVELOPE_CT_OFFSET + XWING_CT_SIZE, end: ENVELOPE_SIZE, error: 'bad_signature', stage: 'signature' },
  ];
  // HS1 innego klucza nad bajtami koperty submission (pod kid Workera).
  const envelopeSigned = new Uint8Array([
    ...text(ENVELOPE_SIG_CONTEXT),
    ...envelope.subarray(0, ENVELOPE_HEADER_SIZE),
    ...envelope.subarray(ENVELOPE_META_OFFSET),
  ]);
  const negatives: Negative[] = [
    { label: 'magic_lgf1', patch: [{ offset: 0, hex: toHex(text('LGF1')) }], error: 'bad_magic', stage: 'parse' },
    { label: 'size_lgf1', truncate: 25_278, error: 'bad_size', stage: 'parse' },
    { label: 'size_short_1', truncate: ENVELOPE_SIZE - 1, error: 'bad_size', stage: 'parse' },
    { label: 'size_long_1', append: 1, error: 'bad_size', stage: 'parse' },
    ...fields.flatMap((f) =>
      [f.start, f.end - 1]
        .filter((offset, i, all) => all.indexOf(offset) === i)
        .map((offset) => ({
          label: `bit_${f.name}_${offset === f.start ? 'first' : 'last'}`,
          patch: [{ offset, xor: offset === f.start ? 0x01 : 0x80 }],
          error: f.error,
          stage: f.stage,
        })),
    ),
    { label: 'signer_kid_unlisted', patch: [{ offset: 14, hex: keyId(otherPublic) }], error: 'unknown_signer', stage: 'signer' },
    {
      label: 'sig_other_key',
      patch: [{ offset: ENVELOPE_HEADER_SIZE, hex: toHex(hs1Sign(otherSecret, envelopeSigned, { deterministic: true })) }],
      error: 'bad_signature',
      stage: 'signature',
    },
    { label: 'swapped_slots', envelope_b64: toBase64(swapped), error: 'decrypt_failed', stage: 'open' },
  ];

  const vectors = {
    note: 'LGF2 (SPEC.md). Klucze testowe, deterministyczne, nie produkcyjne. Generator: test/generate-vectors.ts.',
    spec: 'LGF2',
    sizes: {
      envelope: ENVELOPE_SIZE,
      header: ENVELOPE_HEADER_SIZE,
      meta_offset: ENVELOPE_META_OFFSET,
      ct_offset: ENVELOPE_CT_OFFSET,
      meta_ct: META_CT_SIZE,
      ct: FORM_CT_SIZE,
      seal_overhead: SEAL_OVERHEAD,
      xwing_public: XWING_PUBLIC_SIZE,
      xwing_ct: XWING_CT_SIZE,
      hs1_secret: HS1_SECRET_SIZE,
      hs1_public: HS1_PUBLIC_SIZE,
      hs1_sig: valid.length,
      max_body_bytes: MAX_BODY_BYTES,
    },
    keys: {
      office_seed: toBase64(officeSeed),
      office_public: toBase64(officePublic),
      office_kid: officeKid,
      office_key_line: `${officeKid} ${toBase64(officeSeed)}`,
      worker_hs1_secret: toBase64(workerSecret),
      worker_hs1_public: toBase64(workerPublic),
      worker_kid: keyId(workerPublic),
      selftest_hs1_secret: toBase64(selftestSecret),
      selftest_hs1_public: toBase64(selftestPublic),
      selftest_kid: keyId(selftestPublic),
      other_hs1_secret: toBase64(otherSecret),
      other_hs1_public: toBase64(otherPublic),
      other_kid: keyId(otherPublic),
    },
    form_key: { v: 2, kid: officeKid, alg: 'xwing', pub: toBase64(officePublic) },
    pad: { input: 'abc', size: 16, output: toBase64(pad(text('abc'), 16)) },
    hs1,
    xs1,
    submission: {
      plaintext: submission,
      meta,
      form_kem_rand: toBase64(submissionRand.form),
      meta_kem_rand: toBase64(submissionRand.meta),
      ref: submissionRef(submissionCt),
      envelope_b64: toBase64(envelope),
    },
    selftest: {
      plaintext: selftest,
      meta: selftestMeta,
      form_kem_rand: toBase64(selftestRand.form),
      meta_kem_rand: toBase64(selftestRand.meta),
      ref: submissionRef(selftestCt),
      request: selftestRequest,
      envelope_b64: toBase64(selftestEnvelope),
    },
    negatives,
  };
  return `${JSON.stringify(vectors, null, 1)}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.stdout.write(generateVectors());
}
