import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { CliError, errorResponse, exitCode, parseCommand, runCommand, type Deps, type LinkType } from './crm-accounts-lib';

interface Profile {
  id: string;
  email: string;
  full_name: string;
  role: string;
  is_active: boolean;
  password_set: boolean;
  office_id: string | null;
}

interface AuthUser {
  id: string;
  email: string;
  email_confirmed_at: string | null;
  confirmed_at: string | null;
  last_sign_in_at: string | null;
  created_at: string;
  banned_until: string | null;
}

interface Office {
  id: string;
  is_main: boolean;
  is_active: boolean;
}

const REDIRECT = 'https://app.biuro.example/login';
const MAIN_OFFICE = '00000000-0000-4000-8000-0000000000a1';
const OTHER_OFFICE = '00000000-0000-4000-8000-0000000000a2';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function profile(n: number, patch: Partial<Profile> = {}): Profile {
  return {
    id: id(n),
    email: `osoba${n}@biuro.example`,
    full_name: `Osoba ${n}`,
    role: 'pracownik',
    is_active: true,
    password_set: true,
    office_id: MAIN_OFFICE,
    ...patch,
  };
}

function user(p: Profile, patch: Partial<AuthUser> = {}): AuthUser {
  return {
    id: p.id,
    email: p.email,
    email_confirmed_at: p.password_set ? '2026-12-01T10:00:00Z' : null,
    confirmed_at: p.password_set ? '2026-12-01T10:00:00Z' : null,
    last_sign_in_at: null,
    created_at: '2026-12-01T10:00:00Z',
    banned_until: null,
    ...patch,
  };
}

interface FakeOptions {
  profiles?: Profile[];
  users?: AuthUser[];
  offices?: Office[];
  factors?: Record<string, string[]>;
  resend?: boolean;
  failInsert?: boolean;
  failDeleteFactor?: boolean;
}

/** Stand-in for the parts of the service client crm-accounts uses, with the kill switch trigger's effect on bans. */
interface Call {
  op: string;
  args: Record<string, unknown>;
}

interface Mail {
  to: string;
  type: LinkType;
  tokenHash: string;
  fullName: string;
}

interface FakeEnv {
  deps: Deps;
  calls: Call[];
  mails: Mail[];
  profiles: Profile[];
  users: AuthUser[];
  factors: Record<string, string[]>;
  audits: () => Record<string, unknown>[];
}

function fake(opts: FakeOptions = {}): FakeEnv {
  const profiles = opts.profiles ?? [];
  const users = opts.users ?? profiles.map((p) => user(p));
  const offices = opts.offices ?? [
    { id: OTHER_OFFICE, is_main: false, is_active: true },
    { id: MAIN_OFFICE, is_main: true, is_active: true },
  ];
  const factors = opts.factors ?? {};
  const calls: Call[] = [];
  const mails: Mail[] = [];
  let tokens = 0;
  const ban = (uid: string, banned: boolean) => {
    const u = users.find((x) => x.id === uid);
    if (u) u.banned_until = banned ? '2126-12-01T00:00:00Z' : null;
  };

  const db = {
    from: (table: string) => {
      const rows = table === 'profiles' ? profiles : table === 'offices' ? offices : null;
      expect(rows).not.toBeNull();
      const all = () => Promise.resolve({ data: rows!.map((r) => ({ ...r })), error: null });
      return {
        select: () => ({ order: all, then: (resolve: (v: unknown) => unknown) => all().then(resolve) }),
        insert: async (row: Profile) => {
          calls.push({ op: `insert:${table}`, args: { ...row } });
          if (opts.failInsert) return { error: { code: '23505' } };
          profiles.push({ ...row, password_set: false });
          return { error: null };
        },
        update: (patch: Partial<Profile>) => ({
          eq: async (_col: string, value: string) => {
            calls.push({ op: `update:${table}`, args: { id: value, ...patch } });
            const row = profiles.find((p) => p.id === value);
            if (row) {
              // profiles_access_on_is_active_change: deaktywacja = ban, reaktywacja = zdjęcie bana.
              if (patch.is_active !== undefined && patch.is_active !== row.is_active) ban(row.id, !patch.is_active);
              Object.assign(row, patch);
            }
            return { error: null };
          },
        }),
      };
    },
    rpc: async (name: string, args: { p_user_id: string; p_ban?: boolean }) => {
      calls.push({ op: name, args });
      if (name === 'revoke_user_access') {
        if (args.p_ban) ban(args.p_user_id, true);
        return { data: { sessions: 2, banned: Boolean(args.p_ban) }, error: null };
      }
      return { data: null, error: null };
    },
    auth: {
      admin: {
        listUsers: async () => ({ data: { users: users.map((u) => ({ ...u })) }, error: null }),
        getUserById: async (uid: string) => {
          const u = users.find((x) => x.id === uid);
          return u ? { data: { user: { ...u } }, error: null } : { data: { user: null }, error: { status: 404 } };
        },
        createUser: async (args: { email: string }) => {
          calls.push({ op: 'createUser', args });
          const u: AuthUser = {
            id: id(900 + users.length),
            email: args.email,
            email_confirmed_at: null,
            confirmed_at: null,
            last_sign_in_at: null,
            created_at: '2026-12-09T10:00:00Z',
            banned_until: null,
          };
          users.push(u);
          return { data: { user: u }, error: null };
        },
        deleteUser: async (uid: string) => {
          calls.push({ op: 'deleteUser', args: { id: uid } });
          users.splice(users.findIndex((u) => u.id === uid), 1);
          return { error: null };
        },
        generateLink: async (args: { type: string; email: string }) => {
          calls.push({ op: 'generateLink', args });
          const hashed = `hash${++tokens}`;
          return {
            data: { properties: { action_link: `https://app.biuro.example/auth/v1/verify?token=${hashed}&type=${args.type}`, hashed_token: hashed } },
            error: null,
          };
        },
        updateUserById: async (uid: string, attrs: Record<string, unknown>) => {
          calls.push({ op: 'updateUserById', args: { uid, ...attrs } });
          if (attrs.ban_duration === 'none') ban(uid, false);
          return { data: {}, error: null };
        },
        mfa: {
          listFactors: async ({ userId }: { userId: string }) => ({
            data: { factors: (factors[userId] ?? []).map((f) => ({ id: f })) },
            error: null,
          }),
          deleteFactor: async ({ userId, id: fid }: { userId: string; id: string }) => {
            calls.push({ op: 'deleteFactor', args: { id: fid } });
            if (opts.failDeleteFactor) return { error: { status: 500 } };
            factors[userId] = (factors[userId] ?? []).filter((f) => f !== fid);
            return { error: null };
          },
        },
      },
    },
  };

  const deps: Deps = {
    // Fake implementuje tylko używane metody klienta; pełny typ SupabaseClient nie jest tu osiągalny.
    db: db as unknown as SupabaseClient,
    redirectTo: REDIRECT,
    mailer: {
      configured: async () => opts.resend ?? false,
      send: async (to, type, tokenHash, fullName) => {
        mails.push({ to, type, tokenHash, fullName });
      },
    },
  };
  const audits = () => calls.filter((c) => c.op === 'service_log_audit').map((c) => c.args);
  return { deps, calls, mails, profiles, users, factors, audits };
}

const run = (f: FakeEnv, argv: string[]) => runCommand(f.deps, parseCommand(argv));

async function failure(promise: Promise<unknown>): Promise<CliError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CliError);
  if (!(err instanceof CliError)) throw new Error('expected CliError');
  return err;
}

const poselActive = () => profile(1, { role: 'posel', email: 'posel@biuro.example', full_name: 'Jan Kowalski', office_id: null });

describe('parseCommand', () => {
  it('przyjmuje tylko --nazwa=wartość; wartość zaczynająca się od "-" nie jest opcją', () => {
    expect(parseCommand(['create', '--email=Ewa@Biuro.example', '--full-name=-Ewa', '--role=pracownik', '--json'])).toEqual({
      cmd: 'create',
      email: 'ewa@biuro.example',
      fullName: '-Ewa',
      role: 'pracownik',
      officeId: null,
      sendEmail: false,
      actor: null,
    });
    expect(() => parseCommand(['create', '--email', 'ewa@biuro.example'])).toThrow(CliError);
    expect(() => parseCommand(['create', '--email=ewa@biuro.example', '-x'])).toThrow(CliError);
  });

  it('odrzuca nieznane polecenia, opcje i flagi', () => {
    for (const argv of [[], ['toString'], ['list', '--id=x'], ['disable', `--id=${id(1)}`, '--send-email'], ['list', '--verbose']]) {
      const err = (() => {
        try {
          parseCommand(argv);
        } catch (e) {
          return e;
        }
      })();
      expect(err).toBeInstanceOf(CliError);
      expect(err).toMatchObject({ code: 'args' });
      expect(exitCode(err)).toBe(2);
    }
  });

  it('nie pozwala nadać roli Posła poza create i wymaga UUID', () => {
    expect(() => parseCommand(['set-role', `--id=${id(1)}`, '--role=posel'])).toThrow(expect.objectContaining({ code: 'posel_locked' }));
    expect(() => parseCommand(['link', '--id=1'])).toThrow(expect.objectContaining({ code: 'args' }));
    expect(parseCommand(['link', `--id=${id(1).toUpperCase()}`, '--send-email', '--actor=ewa'])).toEqual({
      cmd: 'link',
      id: id(1),
      sendEmail: true,
      actor: 'ewa',
    });
  });
});

describe('list', () => {
  it('zwraca konta, ban, stan Resend i czy CRM ma już Posła', async () => {
    const paused = profile(3, { is_active: false });
    const f = fake({ profiles: [poselActive(), profile(2, { password_set: false }), paused], resend: true });
    f.users.find((u) => u.id === paused.id)!.banned_until = '2126-01-01T00:00:00Z';
    const result = await run(f, ['list', '--json']);
    expect(result).toMatchObject({ ok: true, resend: true, posel_configured: true });
    expect(result.accounts).toEqual([
      expect.objectContaining({ id: id(1), role: 'posel', password_set: true, banned: false }),
      expect.objectContaining({ id: id(2), password_set: false, office_id: MAIN_OFFICE, banned: false }),
      expect.objectContaining({ id: id(3), is_active: false, banned: true }),
    ]);
  });

  it('posel_configured false, gdy pierwszy Poseł nie ustawił hasła', async () => {
    const f = fake({ profiles: [{ ...poselActive(), password_set: false }] });
    expect(await run(f, ['list'])).toMatchObject({ posel_configured: false, resend: false });
  });
});

describe('create', () => {
  it('zakłada konto Pracownika w głównym biurze i zwraca jednorazowy link (bez linku w audycie)', async () => {
    const f = fake({ profiles: [poselActive()] });
    const result = await run(f, ['create', '--email=anna@biuro.example', '--full-name=Anna Nowak', '--role=pracownik', '--actor=ewa']);
    expect(result).toMatchObject({ ok: true, emailed: false });
    expect(result.link).toMatch(/^https:\/\/app\.biuro\.example\/auth\/v1\/verify\?token=hash1&type=invite$/);
    expect(f.profiles.at(-1)).toMatchObject({ id: result.id, role: 'pracownik', office_id: MAIN_OFFICE, is_active: true });
    expect(f.calls.find((c) => c.op === 'generateLink')?.args).toMatchObject({
      type: 'invite',
      email: 'anna@biuro.example',
      options: { redirectTo: REDIRECT, data: { full_name: 'Anna Nowak' } },
    });
    const [entry] = f.audits();
    expect(entry).toMatchObject({ p_user_id: null, p_action: 'user.create', p_entity_id: result.id });
    expect(entry.p_metadata).toEqual({
      via: 'console',
      console_actor: 'ewa',
      role: 'pracownik',
      email: 'anna@biuro.example',
      office_id: MAIN_OFFICE,
      emailed: false,
    });
    expect(JSON.stringify(f.audits())).not.toContain('hash1');
  });

  it('Administrator bez --office-id nie dostaje biura; podane biuro musi być aktywne', async () => {
    const f = fake({ profiles: [poselActive()], offices: [{ id: MAIN_OFFICE, is_main: true, is_active: false }] });
    await run(f, ['create', '--email=adm@biuro.example', '--full-name=Admin Biura', '--role=administrator']);
    expect(f.profiles.at(-1)).toMatchObject({ role: 'administrator', office_id: null });
    const err = await failure(run(f, ['create', '--email=x@biuro.example', '--full-name=X Y', '--role=asystent', `--office-id=${MAIN_OFFICE}`]));
    expect(err.code).toBe('office_invalid');
  });

  it('--send-email wysyła ten sam link (ten sam token) przez Resend', async () => {
    const f = fake({ profiles: [poselActive()], resend: true });
    const result = await run(f, ['create', '--email=anna@biuro.example', '--full-name=Anna Nowak', '--role=asystent', '--send-email']);
    expect(result).toMatchObject({ ok: true, emailed: true });
    expect(f.mails).toEqual([{ to: 'anna@biuro.example', type: 'invite', tokenHash: 'hash1', fullName: 'Anna Nowak' }]);
  });

  it('--send-email bez Resend: resend_missing i nic nie powstaje', async () => {
    const f = fake({ profiles: [poselActive()] });
    const err = await failure(run(f, ['create', '--email=anna@biuro.example', '--full-name=Anna Nowak', '--role=pracownik', '--send-email']));
    expect(err.code).toBe('resend_missing');
    expect(f.calls.some((c) => c.op === 'createUser')).toBe(false);
  });

  it('adres zajęty przez konto CRM: email_taken z id i stanem konta', async () => {
    const f = fake({ profiles: [poselActive(), profile(2, { is_active: false })] });
    const err = await failure(run(f, ['create', '--email=OSOBA2@biuro.example', '--full-name=Osoba Dwa', '--role=pracownik']));
    expect(errorResponse(err)).toEqual({
      ok: false,
      error: 'email_taken',
      message: expect.any(String),
      id: id(2),
      is_active: false,
    });
    expect(exitCode(err)).toBe(1);
  });

  it('nieużywane konto Auth bez profilu usuwa, używane odrzuca', async () => {
    const orphan = (n: number, used: boolean): AuthUser => ({
      id: id(n),
      email: `sierota${n}@biuro.example`,
      email_confirmed_at: used ? '2026-01-01T00:00:00Z' : null,
      confirmed_at: null,
      last_sign_in_at: null,
      created_at: '2026-01-01T00:00:00Z',
      banned_until: null,
    });
    const f = fake({ profiles: [poselActive()], users: [user(poselActive()), orphan(7, false), orphan(8, true)] });
    await run(f, ['create', '--email=sierota7@biuro.example', '--full-name=Sierota', '--role=pracownik']);
    expect(f.calls.find((c) => c.op === 'deleteUser')?.args).toEqual({ id: id(7) });
    expect(f.audits().map((a) => a.p_action)).toEqual(['user.orphan_auth_deleted', 'user.create']);
    const err = await failure(run(f, ['create', '--email=sierota8@biuro.example', '--full-name=Sierota', '--role=pracownik']));
    expect(err.code).toBe('email_taken');
  });

  it('wycofuje konto Auth, gdy profil się nie zapisze', async () => {
    const f = fake({ profiles: [poselActive()], failInsert: true });
    const err = await failure(run(f, ['create', '--email=anna@biuro.example', '--full-name=Anna Nowak', '--role=pracownik']));
    expect(err.code).toBe('error');
    const created = f.calls.find((c) => c.op === 'createUser');
    expect(created).toBeDefined();
    expect(f.calls.filter((c) => c.op === 'deleteUser')).toHaveLength(1);
    expect(f.users.some((u) => u.email === 'anna@biuro.example')).toBe(false);
  });

  describe('Poseł (pierwsza konfiguracja)', () => {
    it('zakłada pierwszego Posła bez biura', async () => {
      const f = fake();
      const result = await run(f, ['create', '--email=posel@biuro.example', '--full-name=Jan Kowalski', '--role=posel']);
      expect(result).toMatchObject({ ok: true, emailed: false });
      expect(f.profiles).toEqual([expect.objectContaining({ role: 'posel', office_id: null })]);
    });

    it('odmawia, gdy Poseł albo Administrator ma już hasło', async () => {
      for (const existing of [poselActive(), profile(2, { role: 'administrator' })]) {
        const f = fake({ profiles: [existing] });
        const err = await failure(run(f, ['create', '--email=nowy@biuro.example', '--full-name=Nowy Posel', '--role=posel']));
        expect(err.code).toBe('posel_exists');
        expect(f.calls.some((c) => c.op === 'createUser')).toBe(false);
      }
    });

    it('ten sam adres nieaktywowanego Posła: nowy link zamiast drugiego konta', async () => {
      const pending = { ...poselActive(), password_set: false };
      const f = fake({ profiles: [pending, profile(2, { role: 'administrator', password_set: false })] });
      const result = await run(f, ['create', '--email=Posel@biuro.example', '--full-name=Jan Kowalski', '--role=posel']);
      expect(result).toMatchObject({ ok: true, id: pending.id, kind: 'invite', reissued: true, emailed: false });
      expect(f.calls.some((c) => c.op === 'createUser')).toBe(false);
      expect(f.audits().map((a) => a.p_action)).toEqual(['user.invite_resent']);
    });

    it('inny nieaktywowany Poseł blokuje drugie konto Posła', async () => {
      const f = fake({ profiles: [{ ...poselActive(), password_set: false }] });
      const err = await failure(run(f, ['create', '--email=inny@biuro.example', '--full-name=Inny Posel', '--role=posel']));
      expect(err.code).toBe('pending_other');
    });
  });
});

describe('link', () => {
  it('konto z hasłem: link odzyskania; bez hasła: zaproszenie albo magic link po kliknięciu zaproszenia', async () => {
    const clicked = profile(3, { password_set: false });
    const f = fake({
      profiles: [poselActive(), profile(2), profile(4, { password_set: false }), clicked],
    });
    f.users.find((u) => u.id === clicked.id)!.email_confirmed_at = '2026-12-01T00:00:00Z';

    expect(await run(f, ['link', `--id=${id(2)}`])).toMatchObject({ ok: true, id: id(2), kind: 'recovery', emailed: false });
    expect(await run(f, ['link', `--id=${id(4)}`])).toMatchObject({ kind: 'invite' });
    expect(await run(f, ['link', `--id=${id(3)}`])).toMatchObject({ kind: 'invite' });
    expect(f.calls.filter((c) => c.op === 'generateLink').map((c) => c.args.type)).toEqual([
      'recovery',
      'invite',
      'magiclink',
    ]);
    expect(f.audits().map((a) => a.p_action)).toEqual(['user.password_reset_sent', 'user.invite_resent', 'user.invite_resent']);
  });

  it('konto zablokowane: inactive; nieznane: not_found', async () => {
    const f = fake({ profiles: [profile(2, { is_active: false })] });
    expect((await failure(run(f, ['link', `--id=${id(2)}`]))).code).toBe('inactive');
    expect((await failure(run(f, ['link', `--id=${id(9)}`]))).code).toBe('not_found');
  });

  it('--send-email wysyła link odzyskania na adres konta Auth', async () => {
    const f = fake({ profiles: [profile(2)], resend: true });
    f.users[0].email = 'auth@biuro.example';
    expect(await run(f, ['link', `--id=${id(2)}`, '--send-email'])).toMatchObject({ kind: 'recovery', emailed: true });
    expect(f.mails).toEqual([{ to: 'auth@biuro.example', type: 'recovery', tokenHash: 'hash1', fullName: 'Osoba 2' }]);
  });
});

describe('disable / enable (przerwa)', () => {
  it('blokuje konto (sesje + ban + is_active) i przywraca je bez zmiany hasła', async () => {
    const f = fake({ profiles: [poselActive(), profile(2)] });
    expect(await run(f, ['disable', `--id=${id(2)}`])).toEqual({ ok: true, id: id(2), sessions_revoked: 2 });
    expect(f.calls.find((c) => c.op === 'revoke_user_access')?.args).toMatchObject({ p_user_id: id(2), p_ban: true });
    expect(f.profiles[1].is_active).toBe(false);
    expect(f.users[1].banned_until).not.toBeNull();

    expect(await run(f, ['enable', `--id=${id(2)}`])).toEqual({ ok: true, id: id(2), password_set: true });
    expect(f.profiles[1].is_active).toBe(true);
    expect(f.users[1].banned_until).toBeNull();
    expect(f.calls.some((c) => c.op === 'updateUserById' && 'password' in c.args)).toBe(false);
    expect(f.audits().map((a) => a.p_action)).toEqual(['user.paused', 'user.resumed']);
  });

  it('enable na aktywnym koncie zdejmuje pozostały ban', async () => {
    const f = fake({ profiles: [profile(2)] });
    f.users[0].banned_until = '2126-01-01T00:00:00Z';
    await run(f, ['enable', `--id=${id(2)}`]);
    expect(f.users[0].banned_until).toBeNull();
  });

  it('konta Posła nie blokuje się z panelu', async () => {
    const f = fake({ profiles: [poselActive()] });
    expect((await failure(run(f, ['disable', `--id=${id(1)}`]))).code).toBe('posel_locked');
    expect((await failure(run(f, ['remove', `--id=${id(1)}`]))).code).toBe('posel_locked');
    expect(f.calls.some((c) => c.op === 'revoke_user_access')).toBe(false);
  });
});

describe('remove (odbierz dostęp)', () => {
  it('blokuje konto, zastępuje hasło losowym i usuwa 2FA; dane zostają', async () => {
    const f = fake({ profiles: [poselActive(), profile(2)], factors: { [id(2)]: ['f1', 'f2'] } });
    expect(await run(f, ['remove', `--id=${id(2)}`, '--actor=ewa'])).toEqual({
      ok: true,
      id: id(2),
      sessions_revoked: 4,
      mfa_deleted: 2,
    });
    expect(f.profiles[1]).toMatchObject({ is_active: false, password_set: false });
    expect(f.users[1].banned_until).not.toBeNull();
    expect(f.factors[id(2)]).toEqual([]);
    const scramble = String(f.calls.find((c) => c.op === 'updateUserById')?.args.password);
    expect(scramble).toMatch(/^Aa1!.{43}$/);
    expect(f.calls.some((c) => c.op === 'deleteUser')).toBe(false);
    const audit = f.audits().at(-1)!;
    expect(audit).toMatchObject({ p_action: 'user.removed', p_metadata: { console_actor: 'ewa', mfa_deleted: 2 } });
    expect(JSON.stringify(f.audits())).not.toContain(scramble);
  });

  it('częściowa porażka mówi, które kroki już się wykonały', async () => {
    const f = fake({ profiles: [profile(2)], factors: { [id(2)]: ['f1'] }, failDeleteFactor: true });
    const err = await failure(run(f, ['remove', `--id=${id(2)}`]));
    expect(errorResponse(err)).toMatchObject({
      ok: false,
      error: 'error',
      id: id(2),
      failed_step: 'mfa_deleted',
      done: ['sessions_revoked', 'deactivated', 'password_scrambled', 'sessions_revoked_again'],
    });
    expect(f.profiles[0].is_active).toBe(false);
  });
});

describe('set-role', () => {
  it('zmienia rolę i przypisuje biuro Pracownikowi bez biura', async () => {
    const f = fake({ profiles: [poselActive(), profile(2, { role: 'administrator', office_id: null })] });
    expect(await run(f, ['set-role', `--id=${id(2)}`, '--role=pracownik'])).toEqual({ ok: true, id: id(2), role: 'pracownik' });
    expect(f.profiles[1]).toMatchObject({ role: 'pracownik', office_id: MAIN_OFFICE });
    expect(f.audits()[0]).toMatchObject({ p_action: 'user.role_changed', p_metadata: { from: 'administrator', to: 'pracownik' } });
  });

  it('ta sama rola: bez zmian; Poseł: posel_locked', async () => {
    const f = fake({ profiles: [poselActive(), profile(2)] });
    expect(await run(f, ['set-role', `--id=${id(2)}`, '--role=pracownik'])).toEqual({ ok: true, id: id(2), role: 'pracownik' });
    expect(f.calls.some((c) => c.op.startsWith('update:'))).toBe(false);
    expect((await failure(run(f, ['set-role', `--id=${id(1)}`, '--role=administrator']))).code).toBe('posel_locked');
  });
});

describe('reset-mfa (zgubiony telefon)', () => {
  it('usuwa wszystkie 2FA i wylogowuje bez bana; hasło i konto bez zmian; także Poseł', async () => {
    const f = fake({ profiles: [poselActive(), profile(2)], factors: { [id(1)]: ['f1', 'f2'] } });
    expect(await run(f, ['reset-mfa', `--id=${id(1)}`, '--actor=ewa', '--json'])).toEqual({
      ok: true,
      id: id(1),
      mfa_deleted: 2,
      sessions_revoked: 4,
    });
    expect(f.factors[id(1)]).toEqual([]);
    const revokes = f.calls.filter((c) => c.op === 'revoke_user_access').map((c) => c.args.p_ban);
    expect(revokes).toEqual([false, false]);
    expect(f.users[0].banned_until).toBeNull();
    expect(f.profiles[0]).toMatchObject({ is_active: true, password_set: true });
    expect(f.calls.some((c) => c.op === 'updateUserById' || c.op.startsWith('update:'))).toBe(false);
    expect(f.audits()).toEqual([
      expect.objectContaining({
        p_action: 'mfa.admin_reset',
        p_entity_id: id(1),
        p_metadata: expect.objectContaining({ console_actor: 'ewa', deleted_count: 2, sessions_revoked: 4 }),
      }),
    ]);
  });

  it('nieudane usunięcie 2FA: błąd z liczbami i wpis audytu częściowego resetu', async () => {
    const f = fake({ profiles: [profile(2)], factors: { [id(2)]: ['f1'] }, failDeleteFactor: true });
    const err = await failure(run(f, ['reset-mfa', `--id=${id(2)}`]));
    expect(errorResponse(err)).toMatchObject({ ok: false, error: 'error', id: id(2), mfa_deleted: 0 });
    expect(f.audits().map((a) => a.p_action)).toEqual(['mfa.admin_reset_partial']);
  });

  it('nieznane konto: not_found', async () => {
    expect((await failure(run(fake(), ['reset-mfa', `--id=${id(5)}`]))).code).toBe('not_found');
  });
});

describe('errorResponse', () => {
  it('nie przenosi treści nieoczekiwanych błędów', () => {
    const response = errorResponse(new Error('token=secret-value'));
    expect(response).toMatchObject({ ok: false, error: 'error' });
    expect(JSON.stringify(response)).not.toContain('secret-value');
  });
});
