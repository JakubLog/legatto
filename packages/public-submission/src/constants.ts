// Stałe formatu formularza strony posła (LGF2, SPEC.md). Kontrakt z Workerem (legatto-node worker/)
// i bramką hosta (legatto-node site-publisher): zmiana któregokolwiek rozmiaru = nowa wersja koperty.

/** Nazwa wersji koperty (bundle.json Workera, /api/health, kontrakt legatto_forms_envelope). */
export const ENVELOPE_NAME = 'LGF2';

/** Rozmiar plaintextu formularza po dopełnieniu: u32be(len) ‖ JSON ‖ 0x00… */
export const FORM_PLAINTEXT_SIZE = 24_576;
/** Metadane Workera (hash IP, UA) po dopełnieniu. */
export const META_PLAINTEXT_SIZE = 512;

/** X-Wing (ML-KEM-768 + X25519): klucz prywatny = seed 32 B. */
export const XWING_SECRET_SIZE = 32;
export const XWING_PUBLIC_SIZE = 1216;
export const XWING_CT_SIZE = 1120;
/** Losowość enkapsulacji X-Wing (ML-KEM m 32 B ‖ efemeryczny X25519 32 B). */
export const XWING_RAND_SIZE = 64;
export const AEAD_TAG_SIZE = 16;
/** Narzut XS1: ct_kem ‖ tag ChaCha20-Poly1305. */
export const SEAL_OVERHEAD = XWING_CT_SIZE + AEAD_TAG_SIZE; // 1136
/** Szyfrogram formularza z przeglądarki. */
export const FORM_CT_SIZE = FORM_PLAINTEXT_SIZE + SEAL_OVERHEAD; // 25 712
export const META_CT_SIZE = META_PLAINTEXT_SIZE + SEAL_OVERHEAD; // 1648

/** Sloty XS1 (separacja domen w HKDF): przeglądarka i selftest = form, Worker = meta. */
export const SLOT_FORM = 'form';
export const SLOT_META = 'meta';
export type SealSlot = typeof SLOT_FORM | typeof SLOT_META;
/** Prefiks info HKDF w XS1: prefix ‖ slot ‖ 0x00 ‖ office_kid (8 B). */
export const SEAL_INFO_PREFIX = 'legatto-forms-v2 seal\0';

/** HS1 = Ed25519 ‖ ML-DSA-65 (FIPS 204, czyste, ctx ""). */
export const ED25519_SEED_SIZE = 32;
export const ED25519_PUBLIC_SIZE = 32;
export const ED25519_SIG_SIZE = 64;
export const MLDSA65_SEED_SIZE = 32;
export const MLDSA65_PUBLIC_SIZE = 1952;
export const MLDSA65_SIG_SIZE = 3309;
export const HS1_SECRET_SIZE = ED25519_SEED_SIZE + MLDSA65_SEED_SIZE; // 64
export const HS1_PUBLIC_SIZE = ED25519_PUBLIC_SIZE + MLDSA65_PUBLIC_SIZE; // 1984
export const HS1_SIG_SIZE = ED25519_SIG_SIZE + MLDSA65_SIG_SIZE; // 3373

export const ENVELOPE_MAGIC = 'LGF2';
export const ENVELOPE_VERSION = 2;
export const ENVELOPE_HEADER_SIZE = 30; // magic 4, version 1, kind 1, office_kid 8, signer_kid 8, received_at 8
export const ENVELOPE_SIG_SIZE = HS1_SIG_SIZE;
export const ENVELOPE_META_OFFSET = ENVELOPE_HEADER_SIZE + ENVELOPE_SIG_SIZE; // 3403
export const ENVELOPE_CT_OFFSET = ENVELOPE_META_OFFSET + META_CT_SIZE; // 5051
export const ENVELOPE_SIZE = ENVELOPE_CT_OFFSET + FORM_CT_SIZE; // 30 763

export const KIND_SUBMISSION = 1;
export const KIND_SELFTEST = 2;

/** Kontekst podpisu koperty (HS1 Workera). */
export const ENVELOPE_SIG_CONTEXT = 'legatto-forms-v2\0';
/** Kontekst podpisu żądania selftest (HS1 klucza selftest biura). */
export const SELFTEST_SIG_CONTEXT = 'legatto-selftest-v2\0';

/** Wersja body POST /api/submit i /api/selftest oraz /data/form-key.json. */
export const REQUEST_VERSION = 2;
export const FORM_KEY_VERSION = 2;
export const FORM_KEY_ALG = 'xwing';
/** Limit body żądań Workera (selftest ≈ 39 KB). */
export const MAX_BODY_BYTES = 49_152;

/** Koperty starsze niż retencja kolejki (14 dni) + zapas są odrzucane. */
export const MAX_ENVELOPE_AGE_MS = 16 * 24 * 3600 * 1000;
/** Okno czasu żądania selftest (Worker). */
export const SELFTEST_MAX_SKEW_MS = 120_000;
