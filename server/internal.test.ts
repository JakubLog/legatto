// /healthz wewnętrznego portu: które klucze dostają Auth i PostgREST.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createInternalHandler } from './internal';

const ENV = {
  SUPABASE_URL: 'http://api-gw:8000',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  CRON_SECRET: 'cron',
};

/** Atrapa bramki Supabase: korzeń PostgREST tylko dla service_role (jak Envoy od 2026). */
function gateway(calls: { url: string; apikey: string | null; auth: string | null }[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const url = String(input);
    calls.push({ url, apikey: headers.get('apikey'), auth: headers.get('authorization') });
    if (url.endsWith('/auth/v1/health')) return new Response('{}', { status: 200 });
    const ok = headers.get('apikey') === 'service-key' && headers.get('authorization') === 'Bearer service-key';
    return new Response(ok ? '{}' : 'RBAC: access denied', { status: ok ? 200 : 403 });
  }) as typeof fetch;
}

let server: http.Server;
let base: string;
let calls: { url: string; apikey: string | null; auth: string | null }[];
let issuer: string | undefined;

beforeEach(async () => {
  calls = [];
  issuer = process.env.OAUTH_ISSUER;
  process.env.OAUTH_ISSUER = 'https://app.posel-test.pl';
  const handler = createInternalHandler({ env: ENV, version: '9.9.9', hook: null, inviteTemplate: null, fetchImpl: gateway(calls) });
  server = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  if (issuer === undefined) delete process.env.OAUTH_ISSUER;
  else process.env.OAUTH_ISSUER = issuer;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('GET /healthz', () => {
  it('passes when PostgREST answers the service-role key (the gateway refuses its root to anon)', async () => {
    const res = await fetch(`${base}/healthz`);
    const body = (await res.json()) as { status: string; checks: Record<string, boolean> };
    expect(res.status).toBe(200);
    expect(body.checks).toMatchObject({ auth: true, rest: true });
    expect(calls.find((c) => c.url.endsWith('/rest/v1/'))).toMatchObject({ apikey: 'service-key', auth: 'Bearer service-key' });
    expect(calls.find((c) => c.url.endsWith('/auth/v1/health'))).toMatchObject({ apikey: 'anon-key', auth: null });
  });
});
