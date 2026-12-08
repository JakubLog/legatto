// Logika pierwszego konta Posła (server/first-posel.ts). Osobny moduł, żeby dało się ją
// testować bez uruchamiania CLI.
//
// Instancja jest „skonfigurowana”, gdy ma profil Posła albo Administratora z ustawionym hasłem
// (password_set). Do tego czasu pierwsze konto można:
//  - założyć (nie ma jeszcze żadnego profilu Posła/Administratora),
//  - albo ponownie wydać link dla tego samego adresu (link zginął lub wygasł): konto Posła bez
//    hasła dostaje nowe zaproszenie (konto niepotwierdzone) albo magic link (potwierdzone -
//    kliknął zaproszenie, ale nie ustawił hasła; PasswordSetupScreen wymusi hasło).
// Niedokończone konto z innym adresem blokuje założenie nowego: profilu Posła nie da się usunąć
// (trigger ostatniego Posła), a dwa konta Posła na starcie to próba przejęcia instancji.

import { parseArgs } from 'node:util';
import type { SupabaseClient } from '@supabase/supabase-js';
import { DbError } from '../api/_lib/log-safe.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Kody wyjścia CLI (kontrakt z legatto-stack crm-first-account w legatto-node). */
export const EXIT = {
  ok: 0,
  error: 1,
  args: 2,
  configured: 20,
  emailTaken: 21,
  pendingOther: 22,
} as const;

export class CliError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export type Delivery = 'email' | 'link';

export interface FirstPoselArgs {
  email: string;
  name: string;
  delivery: Delivery;
}

export interface FirstPoselResult {
  userId: string;
  mode: 'created' | 'reissued';
  /** Jednorazowy link (tylko --delivery link). */
  link: string | null;
}

export function parseFirstPoselArgs(argv: string[]): FirstPoselArgs {
  let values: { email?: string; name?: string; delivery?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { email: { type: 'string' }, name: { type: 'string' }, delivery: { type: 'string' } },
      strict: true,
    }));
  } catch (err) {
    throw new CliError(EXIT.args, err instanceof Error ? err.message : 'Błędne argumenty');
  }
  const email = values.email?.trim().toLowerCase() ?? '';
  const name = values.name?.trim() ?? '';
  if (!EMAIL_RE.test(email) || email.length > 254) throw new CliError(EXIT.args, 'Podaj poprawny --email');
  if (name.length < 2 || name.length > 200) throw new CliError(EXIT.args, 'Podaj --name (2-200 znaków)');
  if (values.delivery !== 'email' && values.delivery !== 'link') {
    throw new CliError(EXIT.args, 'Podaj --delivery email albo --delivery link');
  }
  return { email, name, delivery: values.delivery };
}

interface AdminProfile {
  id: string;
  email: string;
  role: string;
  password_set: boolean;
}

async function audit(db: SupabaseClient, userId: string, action: string, metadata: Record<string, unknown>): Promise<boolean> {
  const { error } = await db.rpc('service_log_audit', {
    p_user_id: userId,
    p_action: action,
    p_entity_type: 'profile',
    p_entity_id: userId,
    p_metadata: metadata,
  });
  return !error;
}

async function reissue(db: SupabaseClient, profile: AdminProfile, delivery: Delivery, redirectTo: string): Promise<FirstPoselResult> {
  const { data: got, error: getError } = await db.auth.admin.getUserById(profile.id);
  if (getError || !got?.user) {
    throw new CliError(EXIT.error, getError ? new DbError(getError, 'getUserById').message : 'getUserById: brak konta Auth');
  }
  // Link idzie na adres konta Auth, nie na edytowalny profiles.email (jak admin-send-auth-link).
  const email = got.user.email ?? profile.email;
  const confirmed = Boolean(got.user.email_confirmed_at || got.user.confirmed_at);
  let link: string | null = null;
  if (delivery === 'email') {
    const { error } = confirmed
      ? await db.auth.signInWithOtp({ email, options: { shouldCreateUser: false, emailRedirectTo: redirectTo } })
      : await db.auth.admin.inviteUserByEmail(email, { redirectTo });
    if (error) throw new CliError(EXIT.error, new DbError(error, 'Wysyłka linku nieudana').message);
  } else {
    const { data, error } = await db.auth.admin.generateLink(
      confirmed ? { type: 'magiclink', email, options: { redirectTo } } : { type: 'invite', email, options: { redirectTo } },
    );
    if (error || !data?.properties?.action_link) {
      throw new CliError(EXIT.error, error ? new DbError(error, 'Link nieudany').message : 'Link nieudany: brak linku');
    }
    link = data.properties.action_link;
  }
  if (!(await audit(db, profile.id, 'user.invite_resent', { via: 'first-posel', kind: confirmed ? 'magiclink' : 'invite' }))) {
    console.error('Wpis audytu nieudany');
  }
  return { userId: profile.id, mode: 'reissued', link };
}

async function create(db: SupabaseClient, args: FirstPoselArgs, redirectTo: string): Promise<FirstPoselResult> {
  const { email, name, delivery } = args;
  const { data: existing, error: existingError } = await db
    .from('profiles')
    .select('id')
    .ilike('email', email.replace(/[\\%_]/g, (c) => `\\${c}`))
    .limit(1)
    .maybeSingle();
  if (existingError) throw new CliError(EXIT.error, new DbError(existingError, 'profiles').message);
  if (existing) throw new CliError(EXIT.emailTaken, 'Profil z tym adresem już istnieje');

  const { data: created, error: createError } = await db.auth.admin.createUser({
    email,
    email_confirm: false,
    user_metadata: { full_name: name },
  });
  if (createError || !created?.user) {
    const taken = createError?.status === 422 || /already|exists/i.test(createError?.message ?? '');
    const detail = createError ? new DbError(createError, 'createUser').message : 'createUser: brak użytkownika';
    throw new CliError(taken ? EXIT.emailTaken : EXIT.error, taken ? 'Konto Auth z tym adresem już istnieje' : detail);
  }
  const userId = created.user.id;
  const rollback = async () => {
    const { error } = await db.auth.admin.deleteUser(userId);
    if (error) console.error('Wycofanie konta nieudane', new DbError(error, 'deleteUser').message);
  };

  let link: string | null = null;
  if (delivery === 'email') {
    const { error } = await db.auth.admin.inviteUserByEmail(email, { data: { full_name: name }, redirectTo });
    if (error) {
      await rollback();
      throw new CliError(EXIT.error, new DbError(error, 'Zaproszenie nieudane').message);
    }
  } else {
    const { data, error } = await db.auth.admin.generateLink({ type: 'invite', email, options: { redirectTo, data: { full_name: name } } });
    if (error || !data?.properties?.action_link) {
      await rollback();
      throw new CliError(EXIT.error, error ? new DbError(error, 'Link nieudany').message : 'Link nieudany: brak linku');
    }
    link = data.properties.action_link;
  }

  const { error: profileError } = await db
    .from('profiles')
    .insert({ id: userId, email, full_name: name, role: 'posel', is_active: true, office_id: null });
  if (profileError) {
    await rollback();
    throw new CliError(EXIT.error, new DbError(profileError, 'Profil nieudany').message);
  }
  if (!(await audit(db, userId, 'user.create', { role: 'posel', via: 'first-posel', office_id: null }))) {
    console.error('Wpis audytu nieudany');
  }
  return { userId, mode: 'created', link };
}

export async function firstPosel(db: SupabaseClient, args: FirstPoselArgs, redirectTo: string): Promise<FirstPoselResult> {
  const { data, error } = await db
    .from('profiles')
    .select('id, email, role, password_set')
    .in('role', ['posel', 'administrator']);
  if (error) throw new CliError(EXIT.error, new DbError(error, 'profiles').message);
  const admins = (data ?? []) as AdminProfile[];
  if (admins.some((p) => p.password_set)) {
    throw new CliError(EXIT.configured, 'Instancja ma już Posła lub Administratora - kolejne konta zakłada Poseł w panelu.');
  }
  const same = admins.find((p) => p.role === 'posel' && p.email.trim().toLowerCase() === args.email);
  if (admins.some((p) => p !== same)) {
    // Bez adresu w komunikacie: stderr trafia do dziennika systemowego.
    throw new CliError(EXIT.pendingOther, 'Pierwsze konto z innym adresem czeka na aktywację - wydaj link dla tamtego adresu.');
  }
  return same ? reissue(db, same, args.delivery, redirectTo) : create(db, args, redirectTo);
}
