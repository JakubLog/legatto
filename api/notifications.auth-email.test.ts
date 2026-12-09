import type { VercelRequest, VercelResponse } from '@vercel/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import handler from './notifications';

// vi.mock jest wynoszony nad importy, więc atrapa musi powstać w vi.hoisted.
const configured = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock('./_lib/notifications/settings.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  authEmailConfigured: () => configured(),
}));

async function call(method: string) {
  const out: { status: number; body: unknown } = { status: 0, body: null };
  const res = {
    setHeader: () => res,
    status: (code: number) => {
      out.status = code;
      return res;
    },
    json: (body: unknown) => {
      out.body = body;
      return res;
    },
  };
  // Handler czyta tylko method, url i nagłówki; reszta obiektów Vercel nie jest potrzebna.
  const req = { method, url: '/api/notifications?op=auth_email', headers: {} } as unknown as VercelRequest;
  await handler(req, res as unknown as VercelResponse);
  return out;
}

afterEach(() => {
  vi.unstubAllEnvs();
  configured.mockReset();
});

describe('GET /api/notifications?op=auth_email (ekran logowania, bez sesji)', () => {
  it('instalacja biurowa z Resend: reset hasła dostępny, bez klucza w odpowiedzi', async () => {
    vi.stubEnv('LEGATTO_TARGET', 'selfhost');
    configured.mockResolvedValue(true);
    expect(await call('GET')).toEqual({ status: 200, body: { password_reset: true } });
  });

  it('bez Resend albo przy błędzie odczytu: niedostępny', async () => {
    vi.stubEnv('LEGATTO_TARGET', 'selfhost');
    configured.mockResolvedValue(false);
    expect((await call('GET')).body).toEqual({ password_reset: false });
    configured.mockRejectedValue(new Error('db down'));
    expect(await call('GET')).toEqual({ status: 200, body: { password_reset: false } });
  });

  it('Vercel: niedostępny bez pytania bazy', async () => {
    vi.stubEnv('LEGATTO_TARGET', '');
    expect((await call('GET')).body).toEqual({ password_reset: false });
    expect(configured).not.toHaveBeenCalled();
  });

  it('tylko GET', async () => {
    expect((await call('POST')).status).toBe(405);
  });
});
