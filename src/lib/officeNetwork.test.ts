import { describe, expect, it } from 'vitest';

import {
  applyProbe,
  INITIAL_NETWORK_STATE,
  networkView,
  officeNetworkCheckRequired,
  officeVpnHost,
  probeBackend,
  type Reachability,
} from './officeNetwork';

const respond = (status: number) => (async () => new Response('{}', { status })) as typeof fetch;

describe('officeNetworkCheckRequired', () => {
  it('sprawdza sieć biura na obu hostach VPS, na Vercelu nie', () => {
    expect(officeNetworkCheckRequired({ surface: 'crm' })).toBe(true);
    expect(officeNetworkCheckRequired({ surface: 'admin' })).toBe(true);
    expect(officeNetworkCheckRequired({ surface: null })).toBe(false);
  });
});

describe('probeBackend', () => {
  it('każda odpowiedź HTTP, także 5xx i 401, znaczy że sieć biura działa', async () => {
    expect(await probeBackend('https://app.example.pl/auth/v1/health', 'anon', respond(200))).toBe('reachable');
    expect(await probeBackend('https://app.example.pl/auth/v1/health', 'anon', respond(503))).toBe('reachable');
    expect(await probeBackend('https://app.example.pl/auth/v1/health', 'anon', respond(401))).toBe('reachable');
  });

  it('błąd fetch (DNS bez Tailscale) = brak sieci biura', async () => {
    const fail = (() => Promise.reject(new TypeError('Load failed'))) as typeof fetch;
    expect(await probeBackend('https://app.example.pl/auth/v1/health', 'anon', fail)).toBe('unreachable');
  });

  it('brak odpowiedzi w limicie czasu = brak sieci biura', async () => {
    const hang = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch;
    expect(await probeBackend('https://app.example.pl/auth/v1/health', 'anon', hang, 20)).toBe('unreachable');
  });

  it('bez ciasteczek i bez cache HTTP, z kluczem anon', async () => {
    let seen: RequestInit | undefined;
    const spy = (async (_url: string, init?: RequestInit) => {
      seen = init;
      return new Response('{}');
    }) as typeof fetch;
    await probeBackend('https://app.example.pl/auth/v1/health', 'anon', spy);
    expect(seen).toMatchObject({ method: 'GET', credentials: 'omit', cache: 'no-store', headers: { apikey: 'anon' } });
  });
});

describe('networkView', () => {
  const run = (...results: Reachability[]) => results.reduce(applyProbe, INITIAL_NETWORK_STATE);

  it('przed pierwszym wynikiem: sprawdzanie', () => {
    expect(networkView(INITIAL_NETWORK_STATE)).toBe('checking');
  });

  it('brak sieci na starcie: ekran braku sieci biura zamiast logowania', () => {
    expect(networkView(run('unreachable'))).toBe('blocked');
    expect(networkView(run('unreachable', 'unreachable'))).toBe('blocked');
  });

  it('po powrocie sieci: aplikacja', () => {
    expect(networkView(run('reachable'))).toBe('app');
    expect(networkView(run('unreachable', 'reachable'))).toBe('app');
  });

  it('utrata sieci w trakcie pracy: baner, bez zasłaniania aplikacji', () => {
    expect(networkView(run('reachable', 'unreachable'))).toBe('banner');
    expect(networkView(run('reachable', 'unreachable', 'reachable'))).toBe('app');
  });
});

describe('officeVpnHost', () => {
  it('z originu strony posła', () => {
    expect(officeVpnHost({ siteOrigin: 'https://example.pl' }, 'app.example.pl')).toBe('vpn.example.pl');
  });

  it('bez originu strony z hosta CRM albo panelu', () => {
    expect(officeVpnHost({ siteOrigin: null }, 'app.example.pl')).toBe('vpn.example.pl');
    expect(officeVpnHost({ siteOrigin: null }, 'admin.app.example.pl')).toBe('vpn.example.pl');
  });

  it('nieznana domena: null', () => {
    expect(officeVpnHost({ siteOrigin: null }, 'localhost')).toBeNull();
  });
});
