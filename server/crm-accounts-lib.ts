// Konta CRM zakładane z panelu biura (legatto-node office-console → executor → legatto-stack crm-accounts →
// `node /app/server/crm-accounts.mjs <polecenie> --json` w kontenerze app). Logika osobno od CLI
// (server/crm-accounts.ts), żeby testy nie potrzebowały bazy.
//
// Kontrakt (legatto-node docs/CONTRACT.md): argumenty wyłącznie `--nazwa=wartość` (wartość zaczynająca się
// od „-” nie jest opcją), flagi `--json` i `--send-email` bez wartości. Wynik: jeden obiekt JSON na stdout;
// błąd: `{"ok":false,"error":"<kod>","message":"<komunikat po polsku>"}` i kod wyjścia ≠ 0.
//
// Bezpieczeństwo:
//  - jednorazowy link (zaproszenie / odzyskanie) trafia tylko na stdout, nigdy do audytu ani stderr;
//  - Poseł powstaje wyłącznie w pierwszej konfiguracji (create --role=posel z odmowami jak dawne first-posel),
//    a jego konta panel nie blokuje, nie odbiera i nie zmienia mu roli (posel_locked) - to robi dostawca;
//  - przerwa (disable) i odebranie dostępu (remove) korzystają z kill switcha bazy
//    (profiles.is_active → revoke_user_access + ban, 20261107200000_security_kill_switch.sql); remove dodatkowo
//    zastępuje hasło losowym i usuwa 2FA, więc konto wraca tylko przez enable + nowy link.
//  - dane CRM zostają: konta się nie usuwa, bo sprawy, notatki i historia wskazują na użytkownika.

import { randomBytes } from 'node:crypto';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { DbError, errorSummary } from '../api/_lib/log-safe.js';

export type Role = 'posel' | 'administrator' | 'pracownik' | 'asystent';
const ROLES: readonly Role[] = ['posel', 'administrator', 'pracownik', 'asystent'];
const STAFF_ROLES: readonly Role[] = ['administrator', 'pracownik', 'asystent'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Kody błędów kontraktu z panelem biura (legatto-node mapuje je na komunikaty). */
export type ErrorCode =
  | 'args'
  | 'config'
  | 'not_found'
  | 'email_taken'
  | 'posel_exists'
  | 'pending_other'
  | 'resend_missing'
  | 'posel_locked'
  | 'inactive'
  | 'office_invalid'
  | 'error';

export class CliError extends Error {
  readonly code: ErrorCode;
  /** Dodatkowe pola odpowiedzi błędu (np. `id` konta, które już ma ten adres). */
  readonly extra: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

/** Kod wyjścia procesu: 2 błędne argumenty, 1 pozostałe błędy. */
export function exitCode(err: unknown): number {
  return err instanceof CliError && err.code === 'args' ? 2 : 1;
}

/** Odpowiedź błędu na stdout (komunikaty CliError nie niosą treści błędów bazy ani linków). */
export function errorResponse(err: unknown): Record<string, unknown> {
  if (err instanceof CliError) return { ok: false, error: err.code, message: err.message, ...err.extra };
  return { ok: false, error: 'error', message: `Nieoczekiwany błąd (${JSON.stringify(errorSummary(err))})` };
}

// ---------------------------------------------------------------------------------------------------
// Argumenty
// ---------------------------------------------------------------------------------------------------

export type Command =
  | { cmd: 'list' }
  | { cmd: 'create'; email: string; fullName: string; role: Role; officeId: string | null; sendEmail: boolean; actor: string | null }
  | { cmd: 'link'; id: string; sendEmail: boolean; actor: string | null }
  | AccountCommand
  | { cmd: 'set-role'; id: string; role: Role; actor: string | null };

/** Polecenia na jednym koncie bez dodatkowych opcji. */
export interface AccountCommand {
  cmd: 'disable' | 'enable' | 'remove' | 'reset-mfa';
  id: string;
  actor: string | null;
}

/** Opcje `--nazwa=wartość` i flagi `--nazwa` każdego polecenia (`--json` wszędzie: wynik i tak jest JSON-em). */
const SYNTAX: Record<string, { options: readonly string[]; flags: readonly string[] }> = {
  list: { options: [], flags: ['json'] },
  create: { options: ['email', 'full-name', 'role', 'office-id', 'actor'], flags: ['json', 'send-email'] },
  link: { options: ['id', 'actor'], flags: ['json', 'send-email'] },
  disable: { options: ['id', 'actor'], flags: ['json'] },
  enable: { options: ['id', 'actor'], flags: ['json'] },
  remove: { options: ['id', 'actor'], flags: ['json'] },
  'set-role': { options: ['id', 'role', 'actor'], flags: ['json'] },
  'reset-mfa': { options: ['id', 'actor'], flags: ['json'] },
};

function requireId(values: Map<string, string>): string {
  const id = values.get('id') ?? '';
  if (!UUID_RE.test(id)) throw new CliError('args', 'Podaj --id=<UUID konta>');
  return id.toLowerCase();
}

function parseRole(raw: string | undefined, allowed: readonly Role[]): Role {
  if (raw === 'posel' && !allowed.includes('posel')) throw new CliError('posel_locked', 'Roli Posła nie nadaje się w panelu.');
  if (!raw || !allowed.includes(raw as Role)) throw new CliError('args', `Podaj --role=${allowed.join('|')}`);
  return raw as Role;
}

/**
 * Parser `--nazwa=wartość`: żadna wartość nie jest brana z następnego argumentu, więc „-x” w wartości
 * nie staje się opcją. Nieznana opcja albo polecenie = błąd `args`.
 */
export function parseCommand(argv: string[]): Command {
  const [cmd, ...rest] = argv;
  if (!cmd || !Object.hasOwn(SYNTAX, cmd)) throw new CliError('args', `Polecenie: ${Object.keys(SYNTAX).join(' | ')}`);
  const { options: allowed, flags: allowedFlags } = SYNTAX[cmd];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (const arg of rest) {
    const m = /^--([a-z][a-z-]*)(?:=([\s\S]*))?$/.exec(arg);
    if (!m) throw new CliError('args', 'Argumenty tylko w postaci --nazwa=wartość');
    const [, name, value] = m;
    if (value === undefined) {
      if (!allowedFlags.includes(name)) throw new CliError('args', `Nieznana flaga --${name}`);
      flags.add(name);
      continue;
    }
    if (!allowed.includes(name)) throw new CliError('args', `Nieznana opcja --${name}`);
    if (values.has(name)) throw new CliError('args', `Opcja --${name} podana dwa razy`);
    values.set(name, value);
  }
  const actorRaw = values.get('actor')?.trim() ?? '';
  if (actorRaw.length > 100 || /\p{Cc}/u.test(actorRaw)) throw new CliError('args', '--actor: maks. 100 znaków, bez znaków sterujących');
  const actor = actorRaw || null;
  const sendEmail = flags.has('send-email');

  switch (cmd) {
    case 'list':
      return { cmd };
    case 'create': {
      const email = values.get('email')?.trim().toLowerCase() ?? '';
      const fullName = values.get('full-name')?.trim() ?? '';
      if (email.length > 254 || !EMAIL_RE.test(email)) throw new CliError('args', 'Podaj poprawny --email');
      if (fullName.length < 2 || fullName.length > 200 || /\p{Cc}/u.test(fullName)) {
        throw new CliError('args', 'Podaj --full-name (2-200 znaków)');
      }
      const role = parseRole(values.get('role'), ROLES);
      const officeRaw = values.get('office-id');
      if (officeRaw !== undefined && !UUID_RE.test(officeRaw)) throw new CliError('args', 'Podaj --office-id=<UUID biura>');
      return { cmd, email, fullName, role, officeId: officeRaw?.toLowerCase() ?? null, sendEmail, actor };
    }
    case 'link':
      return { cmd, id: requireId(values), sendEmail, actor };
    case 'set-role':
      return { cmd, id: requireId(values), role: parseRole(values.get('role'), STAFF_ROLES), actor };
    default:
      return { cmd: cmd as AccountCommand['cmd'], id: requireId(values), actor };
  }
}

// ---------------------------------------------------------------------------------------------------
// Zależności
// ---------------------------------------------------------------------------------------------------

/** Rodzaj linku GoTrue (generateLink) = rodzaj maila Auth w server/auth-email-hook.ts. */
export type LinkType = 'invite' | 'magiclink' | 'recovery';

export interface Mailer {
  /** Klucz Resend i nadawca ustawione (Integracje → Powiadomienia). */
  configured(): Promise<boolean>;
  /** Mail Auth z linkiem o podanym tokenie (ten sam link, który dostaje panel). */
  send(to: string, type: LinkType, tokenHash: string, fullName: string): Promise<void>;
}

export interface Deps {
  db: SupabaseClient;
  /** Adres strony logowania instancji (AUTH_REDIRECT_URL). */
  redirectTo: string;
  mailer: Mailer;
}

interface Profile {
  id: string;
  email: string;
  full_name: string;
  role: Role;
  is_active: boolean;
  password_set: boolean;
  office_id: string | null;
}

const PROFILE_COLUMNS = 'id, email, full_name, role, is_active, password_set, office_id';

/** Kont biura jest kilkadziesiąt - pełna lista i filtrowanie w kodzie zamiast wzorców ILIKE. */
async function loadProfiles(db: SupabaseClient): Promise<Profile[]> {
  const { data, error } = await db.from('profiles').select(PROFILE_COLUMNS).order('created_at', { ascending: true });
  if (error) throw new CliError('error', new DbError(error, 'profiles').message);
  return (data ?? []) as Profile[];
}

async function loadProfile(db: SupabaseClient, id: string): Promise<Profile> {
  const profile = (await loadProfiles(db)).find((p) => p.id === id);
  if (!profile) throw new CliError('not_found', 'Nie ma konta CRM o tym identyfikatorze.');
  return profile;
}

/** Wszystkie konta Auth (GoTrue admin API nie filtruje po adresie). */
async function listAuthUsers(db: SupabaseClient): Promise<User[]> {
  const users: User[] = [];
  const perPage = 1000;
  for (let page = 1; page <= 100; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage });
    if (error) throw new CliError('error', new DbError(error, 'listUsers').message);
    const batch = data?.users ?? [];
    users.push(...batch);
    if (batch.length < perPage) return users;
  }
  throw new CliError('error', 'listUsers: przekroczono limit stron');
}

async function audit(
  db: SupabaseClient,
  action: string,
  entityId: string,
  actor: string | null,
  metadata: Record<string, unknown>,
): Promise<void> {
  // Aktor to konto panelu biura, nie użytkownik CRM: p_user_id = null, login panelu w metadanych.
  const { error } = await db.rpc('service_log_audit', {
    p_user_id: null,
    p_action: action,
    p_entity_type: 'profile',
    p_entity_id: entityId,
    p_metadata: { via: 'console', ...(actor ? { console_actor: actor } : {}), ...metadata },
  });
  if (error) console.error(`Wpis audytu ${action} nieudany`, errorSummary(error));
}

/** Konto z ustawionym hasłem Posła albo Administratora = CRM skonfigurowany (jak dawne first-posel). */
function crmConfigured(profiles: Profile[]): boolean {
  return profiles.some((p) => (p.role === 'posel' || p.role === 'administrator') && p.password_set);
}

/** Jednorazowy link GoTrue; zwraca adres i token (ten sam trafia do maila przy --send-email). */
async function generateLink(
  deps: Deps,
  type: LinkType,
  email: string,
  fullName: string,
): Promise<{ link: string; tokenHash: string }> {
  const options = { redirectTo: deps.redirectTo, ...(type === 'invite' ? { data: { full_name: fullName } } : {}) };
  const { data, error } = await deps.db.auth.admin.generateLink({ type, email, options });
  const link = data?.properties?.action_link;
  const tokenHash = data?.properties?.hashed_token;
  if (error || !link || !tokenHash) {
    throw new CliError('error', error ? new DbError(error, 'Link nieudany').message : 'Link nieudany: brak linku');
  }
  return { link, tokenHash };
}

/** Mail z tym samym linkiem; błąd wysyłki nie cofa konta (panel i tak pokazuje link). */
async function mailLink(
  deps: Deps,
  to: string,
  type: LinkType,
  tokenHash: string,
  fullName: string,
): Promise<{ emailed: boolean; email_error?: string }> {
  try {
    await deps.mailer.send(to, type, tokenHash, fullName);
    return { emailed: true };
  } catch (err) {
    console.error('Wysyłka linku e-mailem nieudana', errorSummary(err));
    return { emailed: false, email_error: 'Nie udało się wysłać e-maila. Przekaż link osobiście.' };
  }
}

async function requireMailer(deps: Deps, sendEmail: boolean): Promise<void> {
  if (sendEmail && !(await deps.mailer.configured())) {
    throw new CliError('resend_missing', 'Wysyłka e-maili nie jest skonfigurowana (CRM → Integracje → Powiadomienia, klucz Resend).');
  }
}

/** Biuro dla Pracownika i Asystenta: podane, inaczej główne aktywne, inaczej jedyne aktywne, inaczej brak. */
async function resolveOffice(db: SupabaseClient, role: Role, officeId: string | null): Promise<string | null> {
  if (!officeId && role !== 'pracownik' && role !== 'asystent') return null;
  const { data, error } = await db.from('offices').select('id, is_main, is_active');
  if (error) throw new CliError('error', new DbError(error, 'offices').message);
  const offices = (data ?? []) as { id: string; is_main: boolean; is_active: boolean }[];
  if (officeId) {
    if (!offices.some((o) => o.id === officeId && o.is_active)) {
      throw new CliError('office_invalid', 'Wybrane biuro nie istnieje albo jest nieaktywne.');
    }
    return officeId;
  }
  const active = offices.filter((o) => o.is_active);
  return (active.find((o) => o.is_main) ?? (active.length === 1 ? active[0] : null))?.id ?? null;
}

// ---------------------------------------------------------------------------------------------------
// Polecenia
// ---------------------------------------------------------------------------------------------------

async function list(deps: Deps): Promise<Record<string, unknown>> {
  const [profiles, users, resend] = await Promise.all([loadProfiles(deps.db), listAuthUsers(deps.db), deps.mailer.configured()]);
  const now = Date.now();
  const banned = new Set(
    users.filter((u) => u.banned_until && Date.parse(u.banned_until) > now).map((u) => u.id),
  );
  return {
    ok: true,
    accounts: profiles.map((p) => ({
      id: p.id,
      email: p.email,
      full_name: p.full_name,
      role: p.role,
      is_active: p.is_active,
      password_set: p.password_set,
      office_id: p.office_id,
      banned: banned.has(p.id),
    })),
    resend,
    posel_configured: crmConfigured(profiles),
  };
}

/**
 * Nowy jednorazowy link do istniejącego konta: bez hasła zaproszenie (albo magic link, gdy zaproszenie
 * kliknięte, a hasła brak - PasswordSetupScreen i tak wymusi hasło), z hasłem link odzyskania (ekran
 * nowego hasła, potem 2FA). Wcześniejszy link tego konta przestaje działać.
 */
async function issueLink(
  deps: Deps,
  profile: Profile,
  sendEmail: boolean,
  actor: string | null,
): Promise<{ link: string; kind: 'invite' | 'recovery'; emailed: boolean; email_error?: string }> {
  const { data, error } = await deps.db.auth.admin.getUserById(profile.id);
  if (error || !data?.user) {
    throw new CliError('error', error ? new DbError(error, 'getUserById').message : 'getUserById: brak konta Auth');
  }
  const confirmed = Boolean(data.user.email_confirmed_at || data.user.confirmed_at);
  const type: LinkType = profile.password_set ? 'recovery' : confirmed ? 'magiclink' : 'invite';
  // Link na adres konta Auth, nie na edytowalny profiles.email (jak admin-send-auth-link).
  const email = data.user.email || profile.email;
  const { link: url, tokenHash } = await generateLink(deps, type, email, profile.full_name);
  const mail = sendEmail ? await mailLink(deps, email, type, tokenHash, profile.full_name) : { emailed: false };
  const kind = type === 'recovery' ? 'recovery' : 'invite';
  await audit(deps.db, kind === 'recovery' ? 'user.password_reset_sent' : 'user.invite_resent', profile.id, actor, {
    kind: type,
    emailed: mail.emailed,
  });
  return { link: url, kind, ...mail };
}

async function create(deps: Deps, c: Extract<Command, { cmd: 'create' }>): Promise<Record<string, unknown>> {
  const { db } = deps;
  await requireMailer(deps, c.sendEmail);
  const profiles = await loadProfiles(db);
  const sameEmail = profiles.find((p) => p.email.trim().toLowerCase() === c.email);

  if (c.role === 'posel') {
    if (crmConfigured(profiles)) {
      throw new CliError('posel_exists', 'CRM ma już Posła lub Administratora z hasłem. Kolejnych Posłów nie dodaje się w panelu.');
    }
    // Ten sam adres nieaktywowanego Posła: nowy link (zgubiony albo wygasły) zamiast drugiego konta.
    if (sameEmail?.role === 'posel' && sameEmail.is_active) {
      return { ok: true, id: sameEmail.id, ...(await issueLink(deps, sameEmail, c.sendEmail, c.actor)), reissued: true };
    }
    // Drugie konto Posła na starcie = próba przejęcia instancji (profilu Posła nie da się usunąć).
    if (profiles.some((p) => p.role === 'posel')) {
      throw new CliError('pending_other', 'Konto Posła z innym adresem czeka na aktywację. Wydaj link dla tamtego konta.');
    }
  }
  if (sameEmail) {
    throw new CliError('email_taken', 'W CRM jest już konto z tym adresem e-mail.', {
      id: sameEmail.id,
      is_active: sameEmail.is_active,
    });
  }

  const officeId = await resolveOffice(db, c.role, c.officeId);

  // Konto Auth bez profilu (np. z dawnej rejestracji) mogło dostać hasło od kogoś innego niż właściciel
  // adresu: nieużywane usuwamy, używane odrzucamy (jak admin-create-user).
  const orphan = (await listAuthUsers(db)).find((u) => u.email?.toLowerCase() === c.email);
  if (orphan) {
    if (orphan.email_confirmed_at || orphan.confirmed_at || orphan.last_sign_in_at) {
      throw new CliError('email_taken', 'Dla tego adresu istnieje konto logowania bez profilu w CRM. Zgłoś to dostawcy.');
    }
    const { error } = await db.auth.admin.deleteUser(orphan.id);
    if (error) throw new CliError('error', new DbError(error, 'deleteUser (stare konto)').message);
    await audit(db, 'user.orphan_auth_deleted', orphan.id, c.actor, { orphan_created_at: orphan.created_at });
  }

  const { data: created, error: createError } = await db.auth.admin.createUser({
    email: c.email,
    email_confirm: false,
    user_metadata: { full_name: c.fullName },
  });
  if (createError || !created?.user) {
    const taken = createError?.status === 422 || /already|exists/i.test(createError?.message ?? '');
    if (taken) throw new CliError('email_taken', 'Konto z tym adresem powstało w międzyczasie. Spróbuj ponownie.');
    throw new CliError('error', createError ? new DbError(createError, 'createUser').message : 'createUser: brak użytkownika');
  }
  const id = created.user.id;
  const rollback = async () => {
    const { error } = await db.auth.admin.deleteUser(id);
    if (error) console.error('Wycofanie konta nieudane', errorSummary(error));
  };

  let generated: { link: string; tokenHash: string };
  try {
    generated = await generateLink(deps, 'invite', c.email, c.fullName);
  } catch (err) {
    await rollback();
    throw err;
  }
  const { error: profileError } = await db
    .from('profiles')
    .insert({ id, email: c.email, full_name: c.fullName, role: c.role, is_active: true, office_id: officeId });
  if (profileError) {
    await rollback();
    throw new CliError('error', new DbError(profileError, 'Profil nieudany').message);
  }
  const mail = c.sendEmail ? await mailLink(deps, c.email, 'invite', generated.tokenHash, c.fullName) : { emailed: false };
  await audit(db, 'user.create', id, c.actor, { role: c.role, email: c.email, office_id: officeId, emailed: mail.emailed });
  return { ok: true, id, link: generated.link, ...mail };
}

async function link(deps: Deps, c: Extract<Command, { cmd: 'link' }>): Promise<Record<string, unknown>> {
  await requireMailer(deps, c.sendEmail);
  const profile = await loadProfile(deps.db, c.id);
  if (!profile.is_active) throw new CliError('inactive', 'Konto jest zablokowane. Najpierw przywróć dostęp.');
  return { ok: true, id: profile.id, ...(await issueLink(deps, profile, c.sendEmail, c.actor)) };
}

function refusePosel(profile: Profile): void {
  if (profile.role === 'posel') {
    throw new CliError('posel_locked', 'Konto Posła blokuje lub zmienia tylko dostawca na wniosek biura.');
  }
}

/** Sesje, refresh tokeny, tokeny MCP, OAuth, push, zaufane przeglądarki (+ ban). Zwraca liczbę sesji. */
async function revokeAccess(db: SupabaseClient, id: string, reason: string, ban: boolean): Promise<number> {
  const { data, error } = await db.rpc('revoke_user_access', { p_user_id: id, p_reason: reason, p_ban: ban });
  if (error) throw new CliError('error', new DbError(error, 'revoke_user_access').message);
  const sessions = data && typeof data === 'object' && 'sessions' in data ? Number(data.sessions) : 0;
  return Number.isFinite(sessions) ? sessions : 0;
}

async function setActive(db: SupabaseClient, id: string, active: boolean): Promise<void> {
  const { error } = await db.from('profiles').update({ is_active: active }).eq('id', id);
  if (error) throw new CliError('error', new DbError(error, 'profiles.is_active').message);
}

async function disable(deps: Deps, c: AccountCommand): Promise<Record<string, unknown>> {
  const profile = await loadProfile(deps.db, c.id);
  refusePosel(profile);
  // Najpierw odcięcie (liczba sesji do wyniku), potem profil: trigger kill switcha robi to samo i pisze audyt.
  const sessions = await revokeAccess(deps.db, profile.id, 'console.disable', true);
  if (profile.is_active) await setActive(deps.db, profile.id, false);
  await audit(deps.db, 'user.paused', profile.id, c.actor, { sessions_revoked: sessions });
  return { ok: true, id: profile.id, sessions_revoked: sessions };
}

async function enable(deps: Deps, c: AccountCommand): Promise<Record<string, unknown>> {
  const profile = await loadProfile(deps.db, c.id);
  if (!profile.is_active) {
    // Trigger kill switcha zdejmuje ban przy is_active false → true.
    await setActive(deps.db, profile.id, true);
  } else {
    const { error } = await deps.db.auth.admin.updateUserById(profile.id, { ban_duration: 'none' });
    if (error) throw new CliError('error', new DbError(error, 'unban').message);
  }
  await audit(deps.db, 'user.resumed', profile.id, c.actor, { password_set: profile.password_set });
  return { ok: true, id: profile.id, password_set: profile.password_set };
}

async function remove(deps: Deps, c: AccountCommand): Promise<Record<string, unknown>> {
  const { db } = deps;
  const profile = await loadProfile(db, c.id);
  refusePosel(profile);
  const done: string[] = [];
  // Każdy krok jest bezpieczny do powtórzenia; błąd mówi panelowi, co już się stało.
  const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    try {
      const result = await run();
      done.push(name);
      return result;
    } catch (err) {
      const detail = err instanceof CliError ? err.message : JSON.stringify(errorSummary(err));
      throw new CliError('error', `Nie udało się w pełni zablokować konta w CRM (krok ${name}: ${detail}). Spróbuj ponownie.`, {
        id: profile.id,
        failed_step: name,
        done,
      });
    }
  };
  const check = (error: unknown, what: string) => {
    if (error) throw new CliError('error', new DbError(error, what).message);
  };

  let sessions = await step('sessions_revoked', () => revokeAccess(db, profile.id, 'console.remove', true));
  await step('deactivated', async () => {
    if (profile.is_active) await setActive(db, profile.id, false);
  });
  await step('password_scrambled', async () => {
    // Losowe hasło (256 bitów), nikt go nie zna; prefiks spełnia wymagania haseł GoTrue.
    const password = `Aa1!${randomBytes(32).toString('base64url')}`;
    check((await db.auth.admin.updateUserById(profile.id, { password })).error, 'updateUserById');
    check((await db.from('profiles').update({ password_set: false }).eq('id', profile.id)).error, 'profiles.password_set');
  });
  // Sesje zalogowane starym hasłem między krokami.
  sessions += await step('sessions_revoked_again', () => revokeAccess(db, profile.id, 'console.remove', true));
  const mfaDeleted = await step('mfa_deleted', async () => {
    const { data, error } = await db.auth.admin.mfa.listFactors({ userId: profile.id });
    check(error, 'listFactors');
    for (const factor of data?.factors ?? []) {
      check((await db.auth.admin.mfa.deleteFactor({ userId: profile.id, id: factor.id })).error, 'deleteFactor');
    }
    return data?.factors?.length ?? 0;
  });

  await audit(db, 'user.removed', profile.id, c.actor, { sessions_revoked: sessions, mfa_deleted: mfaDeleted });
  return { ok: true, id: profile.id, sessions_revoked: sessions, mfa_deleted: mfaDeleted };
}

async function setRole(deps: Deps, c: Extract<Command, { cmd: 'set-role' }>): Promise<Record<string, unknown>> {
  const profile = await loadProfile(deps.db, c.id);
  refusePosel(profile);
  if (profile.role === c.role) return { ok: true, id: profile.id, role: c.role };
  const officeId = profile.office_id ?? (await resolveOffice(deps.db, c.role, null));
  const { error } = await deps.db.from('profiles').update({ role: c.role, office_id: officeId }).eq('id', profile.id);
  if (error) throw new CliError('error', new DbError(error, 'profiles.role').message);
  await audit(deps.db, 'user.role_changed', profile.id, c.actor, { from: profile.role, to: c.role });
  return { ok: true, id: profile.id, role: c.role };
}

/**
 * Zgubiony telefon z aplikacją uwierzytelniającą: wylogowanie wszędzie (bez bana) i usunięcie wszystkich
 * czynników 2FA; hasło zostaje, więc osoba loguje się nim i od razu wpina nowy kod (MfaEnrollmentScreen).
 * Dla każdej roli, także Posła - kto może to wywołać, decyduje panel (potwierdzenie kodem TOTP).
 * Kolejność jak lockOutAccount: sesje, 2FA, sesje ponownie (sesja aal2 otwarta w międzyczasie).
 */
async function resetMfa(deps: Deps, c: AccountCommand): Promise<Record<string, unknown>> {
  const { db } = deps;
  const profile = await loadProfile(db, c.id);
  let sessions = await revokeAccess(db, profile.id, 'console.reset_mfa', false);
  const { data, error } = await db.auth.admin.mfa.listFactors({ userId: profile.id });
  if (error) throw new CliError('error', new DbError(error, 'listFactors').message);
  let deleted = 0;
  let failed = false;
  for (const factor of data?.factors ?? []) {
    const { error: deleteError } = await db.auth.admin.mfa.deleteFactor({ userId: profile.id, id: factor.id });
    if (deleteError) failed = true;
    else deleted++;
  }
  sessions += await revokeAccess(db, profile.id, 'console.reset_mfa', false);
  await audit(db, failed ? 'mfa.admin_reset_partial' : 'mfa.admin_reset', profile.id, c.actor, {
    target_email: profile.email,
    target_full_name: profile.full_name,
    deleted_count: deleted,
    sessions_revoked: sessions,
  });
  if (failed) {
    throw new CliError('error', 'Nie udało się usunąć wszystkich kodów 2FA. Spróbuj ponownie.', {
      id: profile.id,
      mfa_deleted: deleted,
      sessions_revoked: sessions,
    });
  }
  return { ok: true, id: profile.id, mfa_deleted: deleted, sessions_revoked: sessions };
}

export async function runCommand(deps: Deps, c: Command): Promise<Record<string, unknown>> {
  switch (c.cmd) {
    case 'list':
      return list(deps);
    case 'create':
      return create(deps, c);
    case 'link':
      return link(deps, c);
    case 'disable':
      return disable(deps, c);
    case 'enable':
      return enable(deps, c);
    case 'remove':
      return remove(deps, c);
    case 'set-role':
      return setRole(deps, c);
    case 'reset-mfa':
      return resetMfa(deps, c);
  }
}
