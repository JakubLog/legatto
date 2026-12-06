import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Strażnik inwentarza kryptografii asymetrycznej (PQC): każde miejsce w kodzie, które używa albo nazywa
// klasyczny algorytm asymetryczny (lista NSA CNSA 2.0: ECDSA/ECDH/EdDSA/X25519/RSA i krzywe), musi być
// na liście poniżej z uzasadnieniem. Nowe użycie nie przejdzie CI bez świadomej decyzji. Nazwy grup
// hybrydowych (np. X25519MLKEM768, age1pq1) nie są trafieniami. Testy i wektory testowe są pomijane.
// Inwentarz z właścicielami i procedurami rotacji: ai-lib/context-map/security-rules.md, #32.

const ROOT = path.join(import.meta.dirname, '..');
const SCANNED = ['api', 'server', 'src', 'site', 'packages', 'supabase/functions', 'scripts', 'docker', 'mcpb'];
const EXTENSIONS = /\.(ts|tsx|mjs|js|sh)$/;
const SKIP = /(^|\/)(node_modules|dist|test|fixtures)\/|\.test\.(ts|tsx|mjs)$/;

const CLASSICAL =
  /namedCurve|\bP-(?:256|384|521)\b|prime256v1|secp\d+[rk]1|\b[xX]25519\b|\b[eE]d25519\b|\bECDSA\b|\bECDH\b|createECDH|generateVAPIDKeys|\bRSA(?:-|SSA|_|\b)|\bES256\b|\bRS256\b|\bEdDSA\b|generateKeyPair|\bage1(?!pq1)[02-9ac-hj-np-z]/;

/** Plik albo katalog (z `/` na końcu) -> uzasadnienie. */
const ALLOWED: Record<string, string> = {
  // Formularz strony posła - jeden moduł kryptografii koperty (migracja LGF2/X-Wing + ML-DSA w kontrakcie 3).
  'packages/public-submission/': 'koperta formularza (sealed box / X-Wing, podpis Workera) - jedyny moduł kryptografii formularza',
  'server/intake/': 'intake formularza: klucze biura i allowlista podpisów Workera z packages/public-submission',
  'src/lib/publicSubmission.ts': 'szyfrowanie formularza w przeglądarce (packages/public-submission)',
  'site/build.ts': 'generator strony publikuje klucz publiczny formularza',
  'site/fixtures/': 'konfiguracja testowa generatora strony',
  // Zaufane komputery: ECDSA P-384 (P-256 tylko weryfikacja kluczy sprzed migracji, do wygaśnięcia).
  'src/lib/trustedDevice.ts': 'klucz zaufanego komputera (WebCrypto, nieeksportowalny), parametry po krzywej',
  'supabase/functions/device-login/': 'weryfikacja podpisu zaufanego komputera (verify.ts, tabela po crv)',
  // Web push: P-256 narzucone przez RFC 8291/8292 - akceptacja ryzyka, push bez danych (templates.test.ts).
  'api/_lib/notifications/settings.ts': 'para VAPID (P-256, RFC 8292) - bez wariantu PQ w protokole',
  'api/_lib/notifications/push.ts': 'web push (ECDH P-256 + AES-128-GCM, RFC 8291) - treść bez danych',
  'src/lib/pushSubscription.ts': 'subskrypcja push przeglądarki (klucz VAPID serwera)',
  // Router funkcji upstream: gałąź ES256/RS256 uśpiona (na VPS HS256, JWT_JWKS puste).
  'docker/functions/main/index.ts': 'router edge-runtime upstream - weryfikacja JWT HS256, gałąź JWKS nieużywana',
  // Narzędzia operatora: kontrole i wymuszenia PQ (nazywają algorytmy klasyczne, żeby je odrzucać).
  'scripts/instances/backup.sh': 'odrzuca odbiorców age X25519, wymaga age1pq1',
  'scripts/instances/policy.mjs': 'weakJwksKeys: wykrywa klasyczne klucze podpisu JWT',
  'scripts/instances/doctor.mjs': 'kontrola JWKS instancji Cloud',
  'scripts/ci/tls-group.mjs': 'kontrola grupy TLS X25519MLKEM768',
};

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function isAllowed(rel: string): boolean {
  return Object.keys(ALLOWED).some((entry) => (entry.endsWith('/') ? rel.startsWith(entry) : rel === entry));
}

describe('inwentarz kryptografii asymetrycznej', () => {
  const files = SCANNED.flatMap((dir) => walk(path.join(ROOT, dir)))
    .map((file) => path.relative(ROOT, file).split(path.sep).join('/'))
    .filter((rel) => EXTENSIONS.test(rel) && !SKIP.test(rel));

  it('każde użycie klasycznego algorytmu asymetrycznego jest na liście z uzasadnieniem', () => {
    const hits = files.filter((rel) => CLASSICAL.test(fs.readFileSync(path.join(ROOT, rel), 'utf8')));
    expect(hits.length).toBeGreaterThan(5);
    expect(hits.filter((rel) => !isAllowed(rel))).toEqual([]);
  });

  it('wzorzec łapie algorytmy klasyczne, a nie nazwy hybryd', () => {
    for (const sample of ["namedCurve: 'P-256'", 'x25519.getSharedSecret', 'ed25519.sign', 'ES256', 'RSA-OAEP', 'age1qzwa7s']) {
      expect(sample).toMatch(CLASSICAL);
    }
    for (const sample of ['X25519MLKEM768', 'age1pq1qqqq', 'ML-KEM-768', 'ML-DSA-65', 'SHA-256', 'HS256']) {
      expect(sample).not.toMatch(CLASSICAL);
    }
  });
});
