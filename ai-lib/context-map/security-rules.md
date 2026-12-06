# Legatto - Reguły Bezpieczeństwa

> 20+ reguł bezpieczeństwa dla Vite SPA + Supabase. Czytaj przed praca z auth, inputami, API, danymi użytkowników.

---

## Supabase & RLS (#1-4)

### #1 RLS na każdej tabeli z danymi biura
- KAŻDE zapytanie klienta filtrowane przez RLS (rola, `is_aal2()`, `data_scope`)
- NIGDY bypass RLS w kliencie (service_role key TYLKO w Edge Functions i `api/`)
- Policy coverage: SELECT, INSERT, UPDATE, DELETE

### #2 Izolacja instancji i zakres danych
- Jedna instancja = jeden poseł (ADR 026): dane biur różnych posłów są w osobnych projektach Supabase, bez `tenant_id`
- Widoczność rekordów w instancji: role + `data_scope` (`current_*_scope()`, ADR 016); kod na service_role odtwarza to przez `applyDataScope` (`api/_lib/access.ts`)

### #3 Kaskadowe usuwanie
- CASCADE deletes na foreign keys dla spójności danych
- Nigdy nie zostawiaj osieroconych rekordów (także plików w Storage - kosz i crony sprzątają)

### #4 Atomowe operacje
- RPC zamiast multi-step (check → insert), np. limity, zmiany statusów, `set_module_owners`
- Upsert zamiast check-then-insert (race conditions)

---

## Auth (#5-7)

### #5 Auth check na poczatku każdej operacji
- useAuth() hook w komponentach
- supabase.auth.getUser() w Edge Functions
- NIGDY nie ufaj session z localStorage - ZAWSZE weryfikuj server-side

### #6 Token refresh automatyczny
- Supabase client obsługuje automatycznie
- Nie implementuj własnego token management

### #7 Logout = pełny cleanup
- signOut()
- Wyczyść dane klienta: cache React Query (`queryClient.clear()`), "Ostatnie" wyszukiwarki (`clearRecent()`) - także przy zmianie usera w tej samej karcie (`AuthContext`) - i szkice newslettera (`clearNewsletterDrafts()`, tylko przy jawnym wylogowaniu)
- Zdejmij blokadę trybu prywatnego (`setPrivacyLocked(userId, false)`)
- Redirect na `/` (PWA albo zapamiętane profile na tym komputerze: `/login` z ekranem wyboru profilu - #31)

---

## Walidacja (#8-10)

### #8 Formularze → Zod schema
- react-hook-form + zodResolver
- NIGDY nie ufaj formData bez walidacji
- .parse() (throw on error) w Edge Functions
- .safeParse() w UI (graceful error display)

### #9 Edge Functions → server-side validation
```typescript
const { data: { user }, error } = await supabaseClient.auth.getUser()
if (error || !user) return new Response('Unauthorized', { status: 401 })

const parsed = schema.safeParse(body)
if (!parsed.success) return new Response('Invalid input', { status: 400 })
```

### #10 Upload validation
- Limity rozmiaru i typy MIME wymuszone na bucketach Storage (`file_size_limit`, `allowed_mime_types`; lista: `infrastructure/database.md` → "Storage buckety")
- Klient sprawdza to samo przed wysłaniem (komunikat zamiast błędu serwera)
- Ścieżka pliku w folderze rekordu nadrzędnego (polityki Storage sprawdzają widoczność rodzica)

---

## Sekrety (#11-13)

### #11 Zmienne środowiskowe
- `VITE_*` = PUBLICZNE (widoczne w kliencie)
- Supabase anon key = publiczny (RLS chroni dane)
- `SUPABASE_SERVICE_ROLE_KEY` = NIGDY w kliencie, TYLKO w Edge Functions

### #12 Nigdy nie commituj
- .env, .env.local
- API keys, tokeny
- service_role key

### #13 import.meta.env
- Vite używa `import.meta.env.VITE_*` (NIE process.env)
- Flagi instancji (`INSTANCE_AI`, `INSTANCE_EMAIL`) w UI tylko przez `INSTANCE` z `src/lib/instance.ts` (build-time z parsera `api/_lib/instance.ts`); w `api/` przez `instanceFlags()` / `rejectIfAiDisabled()` - serwer egzekwuje zawsze, UI tylko ukrywa. Nowe flagi: fail-closed (brak = `off`), jeden parser, bez osobnej zmiennej `VITE_*`.
- `api/`: klient Supabase tylko przez `getServiceClient()` / `getAnonClient()` (`api/_lib/supabase.ts`) - brak `SUPABASE_URL` / kluczy = błąd, nie pusty string. Pełnej walidacji env na starcie nadal brak.

---

## Select bezpieczeństwo (#14-15)

### #14 Explicit columns
```typescript
// DOBRZE
.select('id, name, amount, created_at')

// ZLE - nigdy na sensitive data
.select('*')
```

### #15 DTO pattern w hookach
- Hooki definiują explicit kolumny w .select()
- Nie zwracaj więcej niż potrzeba dla UI

---

## Logowanie & Privacy (#16-18)

### #16 NIGDY nie loguj PII
- E-maile, imiona, dane wyborców, IP, tokeny → NIGDY w `console.log` / `console.error`
- Logi serwera: identyfikatory i kody błędów, nie treść rekordów

### #17 Dane osobowe wyborców
- Zgłoszenia publiczne: IP tylko jako hash SHA-256 z solą `PUBLIC_SUBMISSION_IP_SALT`, zgody marketingowe jako jawne kolumny
- Tryb prywatny (PIN) zasłania ekran portalu na współdzielonym urządzeniu

### #18 RODO compliance
- Dane wyborców i kontaktów = dane osobowe; przechowuj minimum niezbędnych danych
- Usunięte rekordy: kosz 7 dni, potem trwale razem z plikami
- Administratorem danych jest poseł danej instancji (stopka newslettera, formularz publiczny)

---

## Frontend (#19-20)

### #19 Nie eksponuj błędów DB
- Błędy bazy → ogólny komunikat w UI ("Coś poszło nie tak")
- Szczegóły → `console.error` bez PII

### #20 Zaproszenia i linki logowania
- Konta zakłada wyłącznie Poseł/Administrator przez Edge Function `admin-create-user` (rejestracja wyłączona, ADR 002)
- Linki zaproszeń i odzyskiwania generuje Supabase Auth (jednorazowe, z wygaśnięciem); jedyny dozwolony redirect = `AUTH_REDIRECT_URL`

---

## Portal biura - utwardzenie po audycie (#21-26)

### #21 aal2 wszędzie, gdzie RLS nie działa
- Edge Functions i Vercel działają na service_role - RLS (`is_aal2()`) ich nie chroni
- Edge Functions: `isCallerAal2` z `supabase/functions/_shared/auth.ts` (fail-closed); Vercel: `isAal2Session` z `api/_lib/jwt.ts` po `auth.getUser(jwt)`
- RPC SECURITY DEFINER dla Posła sprawdzają `is_aal2()` wewnątrz

### #22 Sekrety nigdy w przeglądarce
- Klucze API (allow-lista `secret_setting_keys()`: `anthropic_api_key`, `mistral_api_key`, `getresponse_api_key`, `newsletter_resend_api_key`, `resend_api_key`) i prywatny klucz VAPID zaszyfrowane w Supabase Vault (migracje `20261110170000_secrets_vault.sql`, `20261206100000_integration_providers.sql`); CHECK `app_settings_no_plaintext_secrets` nie wpuszcza ich do `app_settings`. Zapis `set_secret_setting`, status `get_secret_settings_status` (`src/hooks/useSecretSettings.ts`), odczyt tylko service_role przez `service_get_secrets`. Nowy klucz = wpis w `secret_setting_keys()` i `SECRET_SETTING_KEYS` (`src/lib/integration-providers.ts`)
- Hash PIN-u trybu prywatnego tylko w `profile_secrets` (RLS bez polityk, brak grantów); na `profiles` jedynie `has_privacy_pin`
- Limity prób (PIN: 5 → blokada 15 min) wyłącznie po stronie DB, nie w UI

### #23 Audyt nie do podrobienia
- `log_audit` nie jest wykonywalne przez `authenticated` - tylko triggery/RPC SECURITY DEFINER i service_role
- Frontend: `log_client_event` (allow-lista MFA); serwer: `service_log_audit`; MCP: `mcp_log_audit`
- Wartości sekretów nie trafiają do `audit_log` (maskowanie w `app_settings_audit_trigger`)

### #24 Atomowe operacje jednorazowe
- Kod OAuth: `oauth_consume_code` (UPDATE z warunkiem), nigdy check → update
- Limit publicznego formularza: `claim_public_submission_slot` (advisory lock)
- `created_by` ustawia trigger `set_created_by` (INSERT = `auth.uid()`, UPDATE = niezmienne)

### #25 Pobieranie URL-i od użytkownika = SSRF guard
- Zawsze `safeFetch` z `api/_lib/safe-fetch.ts` (http/https, blokada adresów prywatnych IPv4/IPv6, przypięty lookup, walidacja redirectów, limit rozmiaru)
- `redirect_uri` OAuth tylko przez `parseRedirectUri` (`api/_lib/oauth.ts`)

### #26 Nagłówki i formularze publiczne
- `vercel.json`: pełny CSP + `Cross-Origin-Opener-Policy` / `Cross-Origin-Resource-Policy: same-origin`; nowe źródła zewnętrzne dopisuj do CSP
- Publiczne endpointy: honeypot + Cloudflare Turnstile (fail-closed) + rate limit + walidacja długości wszystkich pól
- Domena instancji tylko z konfiguracji (sekrety `ALLOWED_ORIGINS` / `AUTH_REDIRECT_URL`, `OAUTH_ISSUER` albo host żądania) - bez domyślnej domeny w kodzie
- Jeden origin portalu: alias `*.vercel.app` instancji przekieruj (308) na domenę kanoniczną w Vercel → Domains albo wpisem `redirects` z `has: host` w `vercel.json`, poza `/api/cron/*` (Vercel Cron woła adres produkcyjny `*.vercel.app` i nie podąża za przekierowaniem); repozytorium nie zawiera wpisu żadnej instancji.
- `.claude/settings.local.json` nieśledzone (w `.gitignore`)

### #27 Dezaktywacja = kill switch (migracja `20261107200000_security_kill_switch.sql`)
- `profiles.is_active=false` → trigger `profiles_access_on_is_active_change` woła `revoke_user_access(user, reason, ban=true)`: kasuje sesje i refresh tokeny, unieważnia `mcp_tokens`/`oauth_clients`/niewykorzystane `oauth_codes`, banuje konto (`banned_until = now() + 100 lat`; NIE `'infinity'` - GoTrue zwraca wtedy 500). Reaktywacja zdejmuje bana, stare tokeny zostają unieważnione.
- "Wyloguj wszędzie" i reset 2FA (Edge) dodatkowo losują hasło (`_shared/credentials.ts`), ustawiają `password_set=false` i wysyłają link odzyskiwania.
- `is_aal2()` wymaga, by `session_id` z JWT istniał w `auth.sessions` - odwołana sesja traci dostęp do RLS/Storage/Realtime od razu. Ręcznie mintowane JWT do smoke testów muszą mieć `session_id` istniejącej sesji.
- Polityki "własnych wierszy" (PoliAI, tokeny MCP/OAuth, `profiles_update_self`, avatary) mają `is_authenticated_active()`; PIN trybu prywatnego wymaga aal2.

### #28 Strażnik ról
- Trigger `profiles_guard_role_active` (BEFORE INSERT / UPDATE OF role, is_active / DELETE): nikt nie zmienia własnej roli ani aktywności (42501); rolę `posel` nadaje/odbiera i konto Posła (de)aktywuje/usuwa tylko Poseł - administrator dostaje 42501 (ścieżka service_role: trigger nie widzi wywołującego, ta sama reguła jest w kodzie - Edge Functions `isCallerPoselRole` i narzędzie PoliAI `users_update` w `api/_lib/tools/users.ts`; nowy zapis `profiles.role`/`is_active` przez service_role MUST ją powtórzyć); ostatni prawdziwy Poseł (aktywny, `password_set`, zweryfikowany TOTP; `service_other_real_posel_exists`) nie może być zdegradowany, zdezaktywowany ani usunięty (23514) - na każdej ścieżce. Przekazanie władzy: najpierw powołaj drugiego Posła i poczekaj, aż ustawi hasło i 2FA.
- Strażnik w kodzie ocenia stan z odczytu, więc zapis MUST być warunkowy względem tego stanu: `users_update` aktualizuje z `.eq('role', current.role).eq('is_active', current.is_active)` i zwraca błąd, gdy równoległa zmiana (np. Poseł awansował albo zdegradował konto między odczytem a zapisem) dała zero wierszy (test `users.test.ts`, „wyścig odczyt→zapis”). Edge Functions z tym samym wzorcem pre-check (`isCallerPoselRole`) nie mają jeszcze warunku - nowy zapis przez service_role od razu z warunkiem.
- Posel i administrator mają równe uprawnienia w biurze (2026-11-07), z wyjątkiem zarządzania kontami Posłów (tylko Poseł, 2026-11-10).

### #29 Anon i kanały zewnętrzne
- anon ma SELECT wyłącznie na `offices`, `powiaty`, `gminy`, `case_categories` + 3-4 publiczne RPC `get_public_*`; default privileges roli postgres nie dają anon praw do nowych tabel/sekwencji. Nowa tabela publiczna = jawny `grant select ... to anon` + polityka.
- Narzędzia zmieniające konta i ustawienia (`users_update`, `settings_update`) są tylko w kanale PoliAI (z akceptacją), nie w zewnętrznym `/api/mcp`. Tokeny MCP domyślnie wygasają po 90 dniach.
- PoliAI nie renderuje obrazów z markdownu i przepuszcza tylko linki https/http/mailto/tel/względne (ochrona przed eksfiltracją przez prompt injection z publicznych zgłoszeń). Link poza panel pokazuje host; bez potwierdzenia pełnego adresu otwiera się tylko własny origin i `https` na `gov.pl` bez query/fragmentu (`src/components/poliai/linkSafety.ts`). Karta zatwierdzenia pokazuje pełne wartości operacji (bez ucinania).
- Zmiana roli, `scope_*` albo dezaktywacja usuwa rozmowy i załączniki PoliAI użytkownika (trigger `profiles_purge_poliai_on_access_change`) - historia nie przechowuje danych spoza aktualnego zakresu.
- `/n/<slug>` serwuje tylko wysłane wydania, z CSP `sandbox`.

### #30 Hasła i Auth (prod)
- `password_min_length=12` + wymagane małe/duże litery, cyfry i znaki specjalne (Management API i `config.toml`); `disable_signup=true`. HIBP i `sessions_timebox` wymagają planu Pro - niewłączone.

### #31 Zaufane komputery (migracje `20261116100000_trusted_devices.sql`, `20261207120000_trusted_devices_p384.sql`)
- Logowanie bez hasła wyłącznie jako: klucz ECDSA **P-384** zaufanej przeglądarki (nieeksportowalny, IndexedDB, podpis SHA-384) + PIN trybu prywatnego (`privacy_pin_attempt`, ta sama blokada) → sesja **aal1** → kod TOTP. PIN ani klucz nigdy nie zastępują 2FA; przeglądarka nie przechowuje tokenów sesji poza sesją Supabase.
- Klucz rejestruje tylko sesja aal2 (`register_trusted_device`, tylko `crv = P-384`, współrzędne 64 znaki base64url), ważność 30 dni od ostatniego logowania hasłem; wyzwanie jednorazowe (`service_trusted_device_consume`), podpis obejmuje operację.
- Parametry algorytmu po `crv` zapisanego klucza w jednym miejscu: `supabase/functions/device-login/verify.ts` (`DEVICE_KEY_PARAMS`); klient `src/lib/trustedDevice.ts` dobiera skrót po krzywej klucza. Nowy algorytm (docelowo hybryda z ML-DSA, gdy WebCrypto da nieeksportowalne klucze ML-DSA) = wpis w tabeli + RPC + klient.
- Przejście P-256 → P-384 bez wymuszonej ponownej rejestracji: klucze P-256 sprzed migracji logują do własnego `expires_at` (najpóźniej 30 dni po wdrożeniu migracji; nowych wierszy P-256 nie da się dodać, wyzwanie nie przedłuża ważności), a przeglądarka z nowym kodem wymienia klucz na P-384 przy najbliższym wejściu aal2 (`p_replaces`). Wybrane zamiast usunięcia wszystkich kluczy, bo podpis uwierzytelnia żywe, jednorazowe wyzwanie (brak „zbierz teraz, złam później”), a masowe wylogowanie zaufanych komputerów i N-1 bez rejestracji byłyby większym ryzykiem operacyjnym niż ≤ 30 dni P-256. Po tym czasie wpis `P-256` w `DEVICE_KEY_PARAMS` nie ma już wierszy do weryfikacji - usuń go razem z gałęzią P-256 w kliencie w kolejnym wydaniu.
- Wymiana P-256 → P-384 jednorazowo odnawia zaufanie: ścieżka `outdated` (wejście aal2, także z profilu PIN-em + TOTP, bez hasła) rejestruje nowy klucz ze świeżym `expires_at`, więc taki komputer jest zaufany do 30 dni od wymiany, a nie od ostatniego logowania hasłem. Przyjęte: sesja aal2 i tak może wołać `register_trusted_device`, granicą zaufania jest aal2 (TOTP), nie hasło. Kolejna wymiana algorytmu (hybryda z ML-DSA) da ten sam jednorazowy efekt.
- Cofnięcie obrazów do N-1 na schemacie z `20261207120000` (świadome odstępstwo od „N-1 działa na schemacie N” dla funkcji wygody, decyzja właściciela): klient N-1 nie zarejestruje klucza (P-256 → `trusted_device_key_format`, 22023), a `device-login` N-1 nie zweryfikuje kluczy P-384 (400 `bad_request`); stare klucze P-256 działają do `expires_at`. Wszystko fail-closed, logowanie hasłem + 2FA działa. Procedura: nie przywracaj starej treści `register_trusted_device` (wróciłoby P-256) ani nie kasuj kluczy P-384; cofnij razem frontend i funkcję `device-login`; poinformuj zespół, że z profilu trzeba wybrać logowanie hasłem; po powrocie na N klucze P-384 działają do własnego `expires_at`.
- `device-login` odmawia kontu nieaktywnemu, bez `password_set` (po "Wyloguj wszędzie"/resecie 2FA) i bez zweryfikowanego TOTP; `revoke_user_access` usuwa klucze. Nowy kanał logowania = linia w `revoke_user_access` (#27).

### #32 Kryptografia asymetryczna i PQC - inwentarz, ryzyka resztkowe
- **Strażnik:** `scripts/crypto-inventory.test.ts` - każdy plik z klasycznym algorytmem asymetrycznym (ECDSA/ECDH/EdDSA/X25519/X448/RSA, krzywe P-*, algorytmy JWT ES*/RS*/PS*, JWK `kty` EC/OKP/RSA), API `node:crypto` (`createSign`/`createVerify`, `generateKeyPair*`, `publicEncrypt`…, Diffie-Hellman) albo biblioteką (`@noble/curves`, `p256`/`p384`, `jose`, `jsonwebtoken`, `elliptic`, `tweetnacl`, `node-forge`, `libsodium`) musi być na liście z uzasadnieniem. Nie dodawaj kryptografii asymetrycznej poza `packages/public-submission` (formularz) i `supabase/functions/device-login/verify.ts` (zaufane komputery).
- **Formularz strony posła:** koperta i podpis Workera - migracja LGF2 (X-Wing + Ed25519‖ML-DSA-65) w osobnej gałęzi kontraktu 3; koperty LGF1 zebrane wcześniej pozostają podatne na przyszłe odszyfrowanie.
- **Kopie `backup.sh` (tryb Cloud):** tylko odbiorca `age1pq1…` (ML-KEM-768 + X25519), `sslmode=verify-full` z `PGSSLROOTCERT`, test `scripts/instances/backup.test.ts`. Procedura przeszyfrowania starych archiwów X25519: `README.md`, „Kopie `backup.sh`”.
- **TLS klienta Node (`api/`, `server/`):** `engines.node >= 24.7` (OpenSSL ≥ 3.5) - domyślnie oferowana i wybierana jest hybryda `X25519MLKEM768`; kontrola bez sieci `scripts/ci/tls-group.mjs` (test vitest + krok CI na obrazie runtime `app`). Nie ustawiaj `ecdhCurve` (zerwałoby hosty bez hybrydy) ani grupy klasycznej na sztywno. pnpm przypięty skrótem sha512 w `packageManager` (corepack odrzuca inny skrót).
- **Ryzyko resztkowe - Web Push (zaakceptowane):** VAPID = ECDSA P-256 / JWT ES256 (RFC 8292), treść ECDH P-256 + AES-128-GCM (RFC 8291) - algorytmy narzuca protokół i usługi push, wariantu PQ brak; `web.push.apple.com` nie negocjuje też hybrydy w TLS (obserwacja 2026-12-06). Kompensacje: push nie niesie danych - tylko tytuł rodzaju i ścieżka z identyfikatorem (`api/_lib/notifications/templates.ts`, strażnik `templates.test.ts` z wartownikami dla każdego rodzaju i obu wartości `include_titles`); wyłącznik `INSTANCE_PUSH=off` (na VPS domyślnie `off`); rotacja VAPID = usunięcie sekretu z Vault (`settings.ts`), przeglądarki odnawiają subskrypcję. Wrócić, gdy IETF/przeglądarki dadzą wariant PQ.
- **Ryzyko resztkowe - TLS Supabase (dostawca):** pooler Postgresa (`*.pooler.supabase.com:5432`) zestawia TLS 1.3 tylko z X25519 i certyfikatem RSA-2048 CA Supabase (obserwacja 2026-12-06), a tym kanałem idzie cały zrzut `backup.sh` przed szyfrowaniem `age`. Repo wymusza tylko weryfikację certyfikatu (`verify-full`); hybrydy nie wymusimy - ryzyko do czasu przeniesienia instancji na VPS. HTTPS API `*.supabase.co` negocjuje `X25519MLKEM768`. Kontrola kwartalna: `openssl s_client -starttls postgres -groups X25519MLKEM768 -connect <pooler>:5432`; pytanie do Supabase o hybrydę na 5432.
- **Ryzyko resztkowe - JWT sesji w Supabase Cloud:** aplikacja nie weryfikuje podpisów sama (`auth.getUser`), ale klucz podpisu wybiera projekt. `doctor.mjs` → `Auth JWT`: FAIL, gdy JWKS publikuje klucz EC/OKP albo RSA < 3072 (`weakJwksKeys` w `policy.mjs`). Naprawa w panelu (właściciel): Project Settings → JWT Keys → klucz HS256 jako bieżący, po ≥ 1 h (`jwt_expiry`) unieważnić klucz ES256. Na VPS JWT jest HS256 - nie włączaj `JWT_JWKS`/`GOTRUE_JWT_KEYS`.
- **Ryzyko resztkowe - inne (poza repo):** TLS wychodzący z Edge Functions (`edge-runtime`), atestacja GitHub (Sigstore, nie jest ogniwem zaufania wydań), certyfikaty domen Vercela, `api.stripe.com` - po stronie dostawców; ECDSA P-384 w WebCrypto `supabase/edge-runtime:v1.77.9` potwierdzone 2026-12-07 (podpis + weryfikacja `verify.ts`).

### #33 Publikacja strony posła i wersji online newslettera (migracje `20261121220000_site_publish.sql`, `20261207100000_newsletter_publication_guard.sql`, `20261207130000_site_publish_guard_release.sql`)
- Zgłoszenie i wycofanie publikacji szkicu: tylko zarządzający newsletterem (`can_manage_newsletters()`, aal2). Zgłoszone wydanie jest zamrożone (`newsletter_issues_freeze_published`) - wysyłamy to, co opublikowano.
- Szkic, którego treść odrzuca strażnik zero-adres, nie może blokować potoku: `site.mjs snapshot` cofa zgłoszenie po slugu (`service_site_reject_newsletter`), a błąd joba `zero_address` / `zero_address_app` (`--deny-host` i reguły publishera `legatto-node`) cofa w `service_site_publisher_finish` zgłoszenia wszystkich nieopublikowanych szkiców zgłoszonych przed startem joba (audyt `newsletters_released`). Skutek uboczny: odrzucenie z powodu innej treści (np. wpisu bloga) też cofa oczekujące zgłoszenia - zarządzający zgłasza ponownie.
- Ryzyko resztkowe - wycofanie w trakcie joba: job, który zrobił migawkę przed `withdraw_newsletter_publication`, wdroży szkic pod `/n/<slug>` (slug 96 bitów, nieodgadywalny), a `finish` nie oznaczy go jako opublikowanego (panel: „wróciło do edycji”). Wycofanie przy jobie w toku dokłada job (`enqueue_site_publish`, audyt `job_id`), który zastąpi stronę wersją bez szkicu - okno trwa do końca tego następnego joba (minuty), a gdy on się nie powiedzie, do najbliższej udanej publikacji. Niezmiennik wysyłki zostaje zachowany: ponowne zgłoszenie ma `web_publish_requested_at` późniejsze niż start starego joba.

---

## Appendix: OWASP Top 10 Coverage

| # | Kategoria | Pokrycie |
|---|-----------|----------|
| A01 | Broken Access Control | RLS z aal2, data_scope, jawny aal2 w Edge Functions / Vercel, auth checks |
| A02 | Cryptographic Failures | Supabase handles encryption, HTTPS |
| A03 | Injection | Supabase client (parameterized), Zod validation |
| A04 | Insecure Design | Jedna instancja na posła, RLS-first, operacje przez RPC |
| A05 | Security Misconfiguration | Edge Function auth, env vars |
| A06 | Vulnerable Components | pnpm audit, regular updates (`xlsx` z CDN SheetJS, nie z npm) |
| A07 | Auth Failures | Supabase Auth, token refresh |
| A08 | Data Integrity | Zod validation, RLS, CASCADE |
| A09 | Logging Failures | `audit_log` (triggery, RPC SECURITY DEFINER), logi bez PII |
| A10 | SSRF | `safeFetch` (`api/_lib/safe-fetch.ts`) dla pobierania ICS z URL-i użytkownika |

---

_Ostatnia aktualizacja: 2026-11-15_
