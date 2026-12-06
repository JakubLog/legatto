# LGF2 — koperta formularza strony posła

Format wiadomości z publicznego formularza: przeglądarka → Worker (Cloudflare) → kolejka → bramka hosta → `legatto-intake process` w kontenerze `app`. Zastępuje LGF1 (sealed box X25519 + Ed25519) bez okresu przejściowego. Obie warstwy są hybrydowe (klasyczna ‖ postkwantowa): wiadomość pozostaje poufna i autentyczna, dopóki trzyma choć jeden składnik.

Implementacje:

| Miejsce | Rola | Kod |
|---|---|---|
| legatto-app `packages/public-submission` | specyfikacja, implementacja referencyjna, wektory | TypeScript, `@noble/post-quantum` 0.7.1 (pin dokładny), `@noble/*` 2.4 |
| przeglądarka (wyspa formularza) | XS1 slot `form` | ten pakiet |
| legatto-node `worker/` | weryfikacja selftest (HS1), XS1 slot `meta`, podpis koperty (HS1) | TypeScript, te same biblioteki |
| legatto-node `site-publisher` (bramka hosta) | rozbiór, allowlista, weryfikacja HS1 | Python stdlib (`ed25519.py` + `legatto_pq.py`) |
| legatto-app `server/intake` | weryfikacja HS1, otwarcie XS1, walidacja | ten pakiet |

Kontrola niezależna: `test/node-crypto.test.ts` sprawdza wektory przez `node:crypto` (OpenSSL ≥ 3.5) bez kodu pakietu.

## 1. Konwencje

- `‖` konkatenacja bajtów; `u64be` liczba bez znaku 64-bit big-endian; teksty w UTF-8, `\0` = bajt 0x00.
- base64: standardowy alfabet z dopełnieniem `=` (RFC 4648 §4).
- `kid(pk) = SHA-256(pk)[0..8]` (8 B; w JSON i nazwach plików 16 znaków hex małymi literami).
- Bajt `version` i nazwa `LGF2` zmieniają się razem z każdą zmianą tego dokumentu, która zmienia bajty na drucie (następna: LGF3).

## 2. HS1 — podpis hybrydowy

```
sk  = ed_seed[32] ‖ mldsa_seed[32]                          64 B
pk  = Ed25519.pub(ed_seed)[32] ‖ ML-DSA-65.KeyGen(mldsa_seed).pk[1952]   1984 B
sig = Ed25519.Sign(ed_seed, M)[64] ‖ ML-DSA-65.Sign(sk_mldsa, M, ctx="")[3309]   3373 B
```

- Ed25519: RFC 8032 (czysty, bez kontekstu). ML-DSA-65: FIPS 204, wariant czysty (bez prehash), kontekst pusty, klucz z seeda 32 B (`ML-DSA.KeyGen_internal(ξ)`). Podpis ML-DSA może być losowy (hedged, domyślnie) albo deterministyczny; weryfikator nie rozróżnia.
- Weryfikacja: prawda tylko, gdy **oba** podpisy są poprawne dla tego samego `M`. Złe długości = fałsz, nigdy wyjątek.
- Ed25519 ścisły: kanoniczne kodowanie punktów `A` i `R` (y < p, bez „−0”), `S < L`. Implementacja TS dodatkowo odrzuca klucz `A` małego rzędu (noble `zip215: false`); pliki `signers.d` z takim kluczem są odrzucane przy ładowaniu, więc różnica wobec bramki hosta nie dotyczy kluczy z allowlisty.
- Klucze HS1: Worker (podpis koperty) i klucz selftest biura (podpis żądania `/api/selftest`).

## 3. XS1 — szyfrowanie do klucza biura

```
office_sk  = seed[32]
office_pk  = X-Wing.pk(seed)[1216]           = pk_M[1184] ‖ pk_X[32]
office_kid = kid(office_pk)

(ct_kem[1120], ss[32]) = X-Wing.Encaps(office_pk)      ct_kem = ct_M[1088] ‖ ct_X[32]
okm = HKDF-SHA256(ikm=ss, salt="", info="legatto-forms-v2 seal\0" ‖ slot ‖ 0x00 ‖ office_kid[8], L=44)
out = ct_kem ‖ ChaCha20-Poly1305(key=okm[0..32], nonce=okm[32..44], aad="", msg)     |out| = |msg| + 1136
slot = "form" (przeglądarka, selftest) | "meta" (Worker)
```

X-Wing (draft-connolly-cfrg-xwing-kem; implementacja `ml_kem768_x25519` z `@noble/post-quantum` 0.7.1):

```
expanded = SHAKE256(seed, 96)
(pk_M, sk_M) = ML-KEM-768.KeyGen_internal(d = expanded[0..32], z = expanded[32..64])
sk_X = expanded[64..96];  pk_X = X25519(sk_X, 9)
Encaps(pk): rand[64] = m[32] ‖ ek_X[32];  (ss_M, ct_M) = ML-KEM-768.Encaps_internal(pk_M, m);
            ct_X = X25519(ek_X, 9);  ss_X = X25519(ek_X, pk_X)
ss = SHA3-256(ss_M ‖ ss_X ‖ ct_X ‖ pk_X ‖ "\.//^\")
```

- Nonce AEAD pochodzi z HKDF; każdy seal ma świeże `ss`, więc para (klucz, nonce) się nie powtarza.
- `slot` i `office_kid` w `info` wiążą szyfrogram z rolą i kluczem: zamiana `meta_ct` z `ct` albo otwarcie innym kluczem kończy się błędem AEAD.
- Otwarcie wymaga seeda; `office_pk` (do `office_kid`) odbiorca wylicza z seeda.

## 4. Dopełnienie i treść

- `pad(data, size) = u32be(len) ‖ data ‖ 0x00…` do dokładnie `size` bajtów; odbiorca sprawdza `len ≤ size − 4` i zera w dopełnieniu (`src/pad.ts`).
- Formularz: `pad(JSON, 24 576)` → `ct` 25 712 B. Metadane Workera: `pad(JSON, 512)` → `meta_ct` 1648 B.
- Schematy JSON (`v:1`, bez zmian względem LGF1): `plaintextSchema` / `plaintextEnvelopeSchema` (formularz albo selftest) i `metaSchema` w `src/schema.ts`.
- `ref = hex(SHA-256(ct))[0..8]` — numer potwierdzenia zgłaszającego.

## 5. Koperta (30 763 B)

| offset | rozmiar | pole |
|---:|---:|---|
| 0 | 4 | magic `"LGF2"` |
| 4 | 1 | version = 2 |
| 5 | 1 | kind: 1 submission, 2 selftest |
| 6 | 8 | office_kid |
| 14 | 8 | signer_kid = kid(pk HS1 Workera) |
| 22 | 8 | received_at, u64be, ms (zegar Workera) |
| 30 | 3373 | sig = HS1(worker, `"legatto-forms-v2\0"` ‖ bytes[0..30] ‖ meta_ct ‖ ct) |
| 3403 | 1648 | meta_ct = XS1(pad512(meta JSON), slot `"meta"`) |
| 5051 | 25 712 | ct = XS1(pad24576(plaintext JSON), slot `"form"`) — bajty z przeglądarki bez zmian |

Odbiorca sprawdza w tej kolejności i zwraca pierwszy błąd (`EnvelopeError`):

| etap | warunek | błąd |
|---|---|---|
| parse | długość ≠ 30 763 | `bad_size` |
| parse | magic ≠ `LGF2` | `bad_magic` |
| parse | version ≠ 2 | `bad_version` |
| parse | kind ∉ {1, 2} | `bad_kind` |
| signer | signer_kid poza allowlistą (`signers.d`) | `unknown_signer` |
| signature | HS1 niepoprawny | `bad_signature` |
| open | office_kid nieznany | `unknown_office_kid` |
| open | AEAD albo dopełnienie meta/ct niepoprawne | `decrypt_failed` |
| open | JSON/schemat ramki albo rodzaj ≠ `kind` | `bad_plaintext` |

Bramka hosta wykonuje etapy parse, signer, signature. Koperty starsze niż 16 dni (`MAX_ENVELOPE_AGE_MS`, po weryfikacji podpisu) trafiają do kwarantanny jako `expired`. Niepoprawna treść formularza przy poprawnej ramce nie jest błędem koperty: `openEnvelope` zwraca `invalid` (pierwsze złe pole), a baza zapisuje odrzucenie walidacyjne.

## 6. Klucze, pliki, API

- `/data/form-key.json` (strona statyczna) i host `keys/current.json`: `{"v":2,"kid":"<16 hex>","alg":"xwing","pub":"<base64 1216 B>"}`; `kid` musi równać się `kid(pub)`.
- Plik klucza biura (credential `legatto-form-key`): linie `<kid16hex> <base64 seed 32 B>`, `#` = komentarz; pierwsza = bieżący, kolejne = poprzednie (okno rotacji). `legatto-intake keygen --out FILE [--previous FILE]` dopisuje poprzednie klucze i wypisuje `{"kid","alg":"xwing","pub"}`.
- Host `signers.d/<kid>.pub` i `selftest.pub`: base64 klucza publicznego HS1 (1984 B). Credential `legatto-selftest-key`: base64 klucza prywatnego HS1 (64 B).
- `POST /api/submit`: `{"v":2,"kid","ct","turnstile","hp"}`; `ct` = base64 25 712 B (34 284 znaki). Worker sprawdza `kid` przed Turnstile (409 `stale_key` = przeładowanie klucza).
- `POST /api/selftest`: `{"v":2,"kid","ct","ts","nonce","sig"}`; `nonce` = 32 hex; `sig` = base64 HS1 klucza selftest (4500 znaków) nad `"legatto-selftest-v2\0" ‖ ts ‖ 0x00 ‖ nonce ‖ 0x00 ‖ SHA-256(ct)`; okno czasu ±120 s. Limit body obu żądań: `MAX_BODY_BYTES` = 49 152.
- Worker: zmienne `OFFICE_FORM_PUB` (base64 1216 B), `OFFICE_KID`, `SELFTEST_PUB` (base64 1984 B), sekret `SIGNING_KEY` (base64 64 B); `/api/health` zawiera `"envelope":"LGF2"`, `bundle.json` paczki Workera — `"envelope":"LGF2"`. Narzędzia hosta porównują tę wartość z własną stałą; niezgodność = kod wyjścia 5.

## 7. Wektory testowe

Plik `test/vectors.json` — jedyne źródło wektorów. Kopia bajt w bajt: legatto-node `tests/publicsite/fixtures/lgf2-vectors.json`; oba repo trzymają stałą `LGF2_VECTORS_SHA256` (sha256 pliku). Regeneracja (test sprawdza, że daje identyczny plik):

```sh
pnpm exec esbuild packages/public-submission/test/generate-vectors.ts --bundle --platform=node \
  --format=esm --outfile=/tmp/gen-vectors.mjs && node /tmp/gen-vectors.mjs \
  > packages/public-submission/test/vectors.json
```

Determinizm: seedy `sha256("legatto-test-vector:" + etykieta)`, losowość X-Wing jawna (`*_kem_rand`, 64 B), ML-DSA deterministyczny (rnd = 0³²). Klucze są testowe, nigdy produkcyjne.

| Klucz JSON | Zawartość |
|---|---|
| `sizes` | rozmiary z tej specyfikacji |
| `keys` | seed i pk biura, `office_kid`, `office_key_line` (linia pliku klucza); klucze HS1 `worker_*`, `selftest_*`, `other_*` (spoza allowlisty) z `*_kid` |
| `form_key` | treść `/data/form-key.json` |
| `pad` | przykład dopełnienia |
| `hs1` | `message` i `cases[]` `{label, public, sig, ok}`: `valid`, `ed25519_only_valid`, `mldsa_only_valid`, `other_key` |
| `xs1[]` | `{slot, kem_rand, message, shared_secret, okm, sealed}` dla slotów `form` i `meta` (ta sama losowość: równe `ct_kem`, różne AEAD) |
| `submission`, `selftest` | `plaintext`, `meta`, `form_kem_rand`, `meta_kem_rand`, `ref`, `envelope_b64`; selftest także `request` (body `/api/selftest`) |
| `negatives[]` | `{label, error, stage}` + jedna z modyfikacji koperty `submission`: `patch[]` (`{offset, xor}` albo `{offset, hex}` — nadpisanie od offsetu), `truncate` (długość po obcięciu), `append` (liczba bajtów 0x00), `envelope_b64` (cała koperta) |

Negatywy: magic `LGF1`, rozmiar LGF1 i ±1 B, zmieniony bit w pierwszym i ostatnim bajcie każdego pola, `signer_kid` spoza allowlisty, podpis innym kluczem HS1 pod `signer_kid` Workera, zamienione sloty `meta`/`form` przy poprawnym podpisie. Allowlista odbiorcy w testach: tylko `worker_kid`; klucze biura: tylko `office_kid`.
