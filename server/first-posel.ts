// Pierwszy Poseł na nowej instancji (VPS): konto Auth + profil z rolą `posel`. Kolejne konta zakłada
// Poseł w panelu (admin-create-user). Uruchamiane w kontenerze app (env z service_role):
//
//   node /app/server/first-posel.mjs --email <adres> --name "<imię i nazwisko>" --delivery email|link
//
//   --delivery email  zaproszenie mailem (hook Auth → Resend; wymaga klucza Resend i nadawcy w bazie),
//   --delivery link   jednorazowy link ustawienia hasła na stdout - do przekazania Posłowi osobiście,
//                     gdy wysyłka e-mail nie jest jeszcze skonfigurowana. Na serwerze biura wywołuje to
//                     panel biura (legatto-stack crm-first-account).
//
// Kody wyjścia: 0 OK, 1 błąd, 2 błędne argumenty, 20 instancja ma już Posła lub Administratora z hasłem,
// 21 adres zajęty, 22 pierwsze konto z innym adresem czeka na aktywację.
// Ponowne wywołanie z adresem nieaktywowanego jeszcze konta Posła wydaje nowy link (zgubiony lub
// wygasły) zamiast zakładać konto. Szczegóły: server/first-posel-lib.ts.

import { getServiceClient } from '../api/_lib/supabase.js';
import { errorSummary } from '../api/_lib/log-safe.js';
import { CliError, EXIT, firstPosel, parseFirstPoselArgs } from './first-posel-lib.js';

async function run(argv: string[]): Promise<void> {
  const args = parseFirstPoselArgs(argv);
  const redirectTo = process.env.AUTH_REDIRECT_URL?.trim();
  if (!redirectTo) throw new CliError(EXIT.error, 'Brak AUTH_REDIRECT_URL w env kontenera');
  const result = await firstPosel(getServiceClient(), args, redirectTo);

  console.error(
    result.mode === 'created'
      ? `Konto Posła utworzone (id ${result.userId}).`
      : `Nowy link dla nieaktywowanego konta Posła (id ${result.userId}).`,
  );
  if (result.link) {
    // Jedyny wynik na stdout: jednorazowy link do przekazania Posłowi (nie zapisuj go w logach).
    process.stdout.write(`${result.link}\n`);
  } else {
    console.error('Wiadomość wysłana na podany adres.');
  }
}

run(process.argv.slice(2)).then(
  () => process.exit(EXIT.ok),
  (err: unknown) => {
    // Komunikaty CliError nie niosą treści błędów bazy/Auth (tylko kody) - reszta jako podsumowanie.
    console.error(err instanceof CliError ? err.message : errorSummary(err));
    process.exit(err instanceof CliError ? err.code : EXIT.error);
  },
);
