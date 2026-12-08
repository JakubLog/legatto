import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { CliError, EXIT, firstPosel, parseFirstPoselArgs, type FirstPoselArgs } from './first-posel-lib';

interface Profile {
  id: string;
  email: string;
  role: string;
  password_set: boolean;
}

interface AuthUser {
  id: string;
  email: string;
  email_confirmed_at: string | null;
  confirmed_at: string | null;
}

const REDIRECT = 'https://app.biuro.example/login';

/** Minimal in-memory stand-in for the parts of the service client first-posel uses. */
function fakeDb(profiles: Profile[], users: AuthUser[] = []) {
  const calls: { op: string; args: unknown }[] = [];
  const link = (type: string, email: string) => `https://app.biuro.example/auth/v1/verify?token=t&type=${type}&e=${email}`;
  const db = {
    from: (table: string) => {
      expect(table).toBe('profiles');
      return {
        select: () => ({
          in: async (_col: string, roles: string[]) => ({ data: profiles.filter((p) => roles.includes(p.role)), error: null }),
          ilike: (_col: string, pattern: string) => ({
            limit: () => ({
              maybeSingle: async () => ({
                data: profiles.find((p) => p.email.toLowerCase() === pattern.replace(/\\(.)/g, '$1')) ?? null,
                error: null,
              }),
            }),
          }),
        }),
        insert: async (row: Profile & { full_name: string }) => {
          calls.push({ op: 'insert', args: row });
          profiles.push({ id: row.id, email: row.email, role: row.role, password_set: false });
          return { error: null };
        },
      };
    },
    rpc: async (name: string, args: unknown) => {
      calls.push({ op: name, args });
      return { error: null };
    },
    auth: {
      signInWithOtp: async (args: unknown) => {
        calls.push({ op: 'signInWithOtp', args });
        return { error: null };
      },
      admin: {
        getUserById: async (id: string) => {
          const user = users.find((u) => u.id === id);
          return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 404 } };
        },
        createUser: async (args: { email: string }) => {
          calls.push({ op: 'createUser', args });
          const user = { id: `id-${users.length + 1}`, email: args.email, email_confirmed_at: null, confirmed_at: null };
          users.push(user);
          return { data: { user }, error: null };
        },
        deleteUser: async (id: string) => {
          calls.push({ op: 'deleteUser', args: id });
          return { error: null };
        },
        inviteUserByEmail: async (email: string, args: unknown) => {
          calls.push({ op: 'inviteUserByEmail', args: { email, ...(args as object) } });
          return { error: null };
        },
        generateLink: async (args: { type: string; email: string }) => {
          calls.push({ op: 'generateLink', args });
          return { data: { properties: { action_link: link(args.type, args.email) } }, error: null };
        },
      },
    },
  };
  return { db: db as unknown as SupabaseClient, calls, profiles };
}

const ARGS: FirstPoselArgs = { email: 'posel@example.pl', name: 'Jan Kowalski', delivery: 'link' };

async function code(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof CliError) return err.code;
    throw err;
  }
  return EXIT.ok;
}

describe('parseFirstPoselArgs', () => {
  it('normalises the address and needs a delivery mode', () => {
    expect(parseFirstPoselArgs(['--email', ' Posel@Example.PL ', '--name', ' Jan ', '--delivery', 'link'])).toEqual({
      email: 'posel@example.pl',
      name: 'Jan',
      delivery: 'link',
    });
    for (const argv of [
      ['--email', 'x', '--name', 'Jan', '--delivery', 'link'],
      ['--email', 'a@b.pl', '--name', 'J', '--delivery', 'link'],
      ['--email', 'a@b.pl', '--name', 'Jan', '--delivery', 'sms'],
      ['--email', 'a@b.pl', '--name', 'Jan', '--delivery', 'link', '--extra', '1'],
    ]) {
      expect(() => parseFirstPoselArgs(argv)).toThrow(CliError);
    }
  });
});

describe('firstPosel', () => {
  it('creates a confirmed-later posel account without a password and returns a one-time invite link', async () => {
    const { db, calls, profiles } = fakeDb([]);
    const result = await firstPosel(db, ARGS, REDIRECT);
    expect(result.mode).toBe('created');
    expect(result.link).toContain('type=invite');
    const created = calls.find((c) => c.op === 'createUser')?.args as Record<string, unknown>;
    expect(created).not.toHaveProperty('password');
    expect(created.email_confirm).toBe(false);
    expect(profiles).toEqual([{ id: result.userId, email: 'posel@example.pl', role: 'posel', password_set: false }]);
    expect(calls.some((c) => c.op === 'service_log_audit')).toBe(true);
    expect(calls.some((c) => c.op === 'inviteUserByEmail')).toBe(false); // no outbound mail in link mode
  });

  it('refuses once a posel or administrator has set a password', async () => {
    for (const role of ['posel', 'administrator']) {
      const { db, calls } = fakeDb([{ id: 'a', email: 'inny@example.pl', role, password_set: true }]);
      expect(await code(firstPosel(db, ARGS, REDIRECT))).toBe(EXIT.configured);
      expect(calls.filter((c) => c.op !== 'service_log_audit')).toEqual([]);
    }
  });

  it('re-issues the link for the same pending account instead of creating another one', async () => {
    const pending = { id: 'p1', email: 'Posel@example.pl', role: 'posel', password_set: false };
    const unconfirmed = fakeDb([{ ...pending }], [{ id: 'p1', email: 'posel@example.pl', email_confirmed_at: null, confirmed_at: null }]);
    const first = await firstPosel(unconfirmed.db, ARGS, REDIRECT);
    expect([first.mode, first.userId]).toEqual(['reissued', 'p1']);
    expect(first.link).toContain('type=invite');
    expect(unconfirmed.calls.some((c) => c.op === 'createUser')).toBe(false);

    // Invite already clicked but no password set: a magic link, the app then forces the password.
    const confirmed = fakeDb([{ ...pending }], [{ id: 'p1', email: 'posel@example.pl', email_confirmed_at: 'x', confirmed_at: 'x' }]);
    expect((await firstPosel(confirmed.db, ARGS, REDIRECT)).link).toContain('type=magiclink');
  });

  it('refuses a second address while another first account waits for activation', async () => {
    const { db, calls } = fakeDb([{ id: 'p1', email: 'inny@example.pl', role: 'posel', password_set: false }]);
    expect(await code(firstPosel(db, ARGS, REDIRECT))).toBe(EXIT.pendingOther);
    expect(calls).toEqual([]);
  });

  it('refuses an address used by another profile and rolls back nothing it did not create', async () => {
    const { db, calls } = fakeDb([{ id: 'x', email: 'posel@example.pl', role: 'pracownik', password_set: true }]);
    expect(await code(firstPosel(db, ARGS, REDIRECT))).toBe(EXIT.emailTaken);
    expect(calls).toEqual([]);
  });

  it('email delivery sends the invitation and prints no link', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db, calls } = fakeDb([]);
    const result = await firstPosel(db, { ...ARGS, delivery: 'email' }, REDIRECT);
    expect(result.link).toBeNull();
    expect(calls.some((c) => c.op === 'inviteUserByEmail')).toBe(true);
  });
});
