import { describe, expect, it } from 'vitest';

import { fetchPasswordResetAvailable, requestPasswordReset, type ResetAuth } from './passwordReset';

function auth(result: () => Promise<{ error: { status?: number } | null }>) {
  const calls: { email: string; redirectTo: string }[] = [];
  const client: ResetAuth = {
    resetPasswordForEmail: (email, options) => {
      calls.push({ email, redirectTo: options.redirectTo });
      return result();
    },
  };
  return { client, calls };
}

describe('requestPasswordReset', () => {
  it('wysyła znormalizowany adres z przekierowaniem na /login', async () => {
    const { client, calls } = auth(async () => ({ error: null }));
    expect(await requestPasswordReset(client, '  Ewa@Biuro.Example ', 'https://app.biuro.example/login')).toBe('sent');
    expect(calls).toEqual([{ email: 'ewa@biuro.example', redirectTo: 'https://app.biuro.example/login' }]);
  });

  it('ta sama odpowiedź dla każdej odpowiedzi serwera (bez wyliczania kont)', async () => {
    // Limit dla adresu, nieudana wysyłka hooka, nieznany adres - wszystko wygląda jak wysłany link.
    for (const status of [429, 500, 503, 422, 400]) {
      const { client } = auth(async () => ({ error: { status } }));
      expect(await requestPasswordReset(client, 'ktos@biuro.example', 'https://x/login')).toBe('sent');
    }
  });

  it('brak połączenia: osobny komunikat', async () => {
    expect(await requestPasswordReset(auth(async () => ({ error: { status: 0 } })).client, 'a@b.pl', 'https://x/login')).toBe('offline');
    expect(
      await requestPasswordReset(auth(() => Promise.reject(new TypeError('fetch failed'))).client, 'a@b.pl', 'https://x/login'),
    ).toBe('offline');
  });
});

describe('fetchPasswordResetAvailable', () => {
  const respond = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

  it('prawda tylko dla { password_reset: true }', async () => {
    expect(await fetchPasswordResetAvailable(respond(200, { password_reset: true }))).toBe(true);
    expect(await fetchPasswordResetAvailable(respond(200, { password_reset: false }))).toBe(false);
    expect(await fetchPasswordResetAvailable(respond(200, { password_reset: 'yes' }))).toBe(false);
    expect(await fetchPasswordResetAvailable(respond(500, { password_reset: true }))).toBe(false);
    expect(await fetchPasswordResetAvailable((() => Promise.reject(new Error('offline'))) as typeof fetch)).toBe(false);
  });

  it('pyta publiczną operację auth_email', async () => {
    const urls: string[] = [];
    await fetchPasswordResetAvailable((async (url: string) => {
      urls.push(url);
      return new Response('{}');
    }) as typeof fetch);
    expect(urls).toEqual(['/api/notifications?op=auth_email']);
  });
});
