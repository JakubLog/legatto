// Konta CRM z panelu biura (VPS). Uruchamiane w kontenerze app (env z service_role) przez
// `legatto-stack crm-accounts <polecenie> …` z legatto-node:
//
//   node /app/server/crm-accounts.mjs list --json
//   node /app/server/crm-accounts.mjs create --email=E --full-name=N --role=posel|administrator|pracownik|asystent
//                                            [--office-id=UUID] [--send-email] [--actor=LOGIN] --json
//   node /app/server/crm-accounts.mjs link --id=UUID [--send-email] [--actor=LOGIN] --json
//   node /app/server/crm-accounts.mjs disable|enable|remove|reset-mfa --id=UUID [--actor=LOGIN] --json
//   node /app/server/crm-accounts.mjs set-role --id=UUID --role=administrator|pracownik|asystent [--actor=LOGIN] --json
//
// Wynik: jeden obiekt JSON na stdout (także błąd: {"ok":false,"error","message"}), kod wyjścia 0 / 1 / 2 (argumenty).
// Jednorazowe linki są tylko na stdout. --send-email wysyła ten sam link przez Resend (klucz i nadawca
// z Integracje → Powiadomienia); bez konfiguracji błąd resend_missing. Szczegóły: server/crm-accounts-lib.ts.

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getServiceClient } from '../api/_lib/supabase.js';
import { configuredInstanceOrigin } from '../api/_lib/issuer.js';
import { authEmailConfigured } from '../api/_lib/notifications/settings.js';
import { buildAuthEmails, readInviteTemplate, sendAuthEmail } from './auth-email-hook.js';
import { CliError, errorResponse, exitCode, parseCommand, runCommand, type Mailer } from './crm-accounts-lib.js';

// Obraz: /app/server/crm-accounts.mjs → katalog aplikacji /app (szablon zaproszenia w supabase/templates).
const APP_ROOT = process.env.LEGATTO_APP_ROOT?.trim() || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const mailer: Mailer = {
  configured: authEmailConfigured,
  send: async (to, type, tokenHash, fullName) => {
    const origin = configuredInstanceOrigin();
    if (!origin) throw new Error('Brak adresu instancji (OAUTH_ISSUER)');
    const [email] = buildAuthEmails(
      {
        user: { email: to, user_metadata: { full_name: fullName } },
        email_data: { token_hash: tokenHash, email_action_type: type, redirect_to: process.env.AUTH_REDIRECT_URL?.trim() },
      },
      origin,
      readInviteTemplate(APP_ROOT),
    );
    await sendAuthEmail(email, `crm-accounts-${randomUUID()}`);
  },
};

async function run(argv: string[]): Promise<Record<string, unknown>> {
  const command = parseCommand(argv);
  const redirectTo = process.env.AUTH_REDIRECT_URL?.trim();
  if (!redirectTo) throw new CliError('config', 'Brak AUTH_REDIRECT_URL w env kontenera app.');
  let db;
  try {
    db = getServiceClient();
  } catch (err) {
    // Komunikat getServiceClient wymienia tylko nazwy brakujących zmiennych.
    throw new CliError('config', err instanceof Error ? err.message : 'Brak konfiguracji Supabase w env kontenera app.');
  }
  return runCommand({ db, redirectTo, mailer }, command);
}

run(process.argv.slice(2)).then(
  (result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(0);
  },
  (err: unknown) => {
    process.stdout.write(`${JSON.stringify(errorResponse(err))}\n`);
    process.exit(exitCode(err));
  },
);
