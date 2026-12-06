import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rpc, invoke, verifyOtp } = vi.hoisted(() => ({ rpc: vi.fn(), invoke: vi.fn(), verifyOtp: vi.fn() }));

vi.mock('@/integrations/supabase/client', () => ({
  supabase: { rpc, functions: { invoke }, auth: { verifyOtp } },
}));

import type { Profile } from '@/integrations/supabase/types';
import { verifyDeviceSignature } from '../../supabase/functions/device-login/verify.ts';
import {
  listRememberedProfiles,
  setRememberIntent,
  signInWithTrustedDevice,
  syncRememberedProfile,
  type RememberedProfile,
} from './trustedDevice';

// ---------------------------------------------------------------------------
// Minimal in-memory IndexedDB (only what trustedDevice.ts uses) and sessionStorage.
// ---------------------------------------------------------------------------
type Row = Record<string, unknown> & { userId: string };
let rows = new Map<string, Row>();

function fakeIndexedDb() {
  return {
    open() {
      const db = {
        createObjectStore() {},
        close() {},
        transaction() {
          const tx = {
            oncomplete: null as (() => void) | null,
            onerror: null,
            onabort: null,
            error: null,
            objectStore: () => ({
              getAll: () => respond(() => [...rows.values()].map((r) => ({ ...r }))),
              put: (value: Row) => respond(() => void rows.set(value.userId, { ...value })),
              delete: (key: string) => respond(() => void rows.delete(key)),
            }),
          };
          function respond<T>(compute: () => T) {
            const req: { result?: T } = {};
            queueMicrotask(() => {
              req.result = compute();
              tx.oncomplete?.();
            });
            return req;
          }
          return tx;
        },
      };
      const req = { result: db, onsuccess: null as (() => void) | null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };
}

function fakeSessionStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

const USER_ID = '11111111-1111-4111-8111-111111111111';
const profile = {
  id: USER_ID,
  email: 'posel@test.local',
  full_name: 'Jan Poseł',
  avatar_url: null,
  updated_at: '2026-12-06T00:00:00Z',
  has_privacy_pin: true,
} as unknown as Profile;

const registered: Record<string, unknown>[] = [];

beforeEach(() => {
  rows = new Map();
  registered.length = 0;
  vi.stubGlobal('indexedDB', fakeIndexedDb());
  vi.stubGlobal('sessionStorage', fakeSessionStorage());
  rpc.mockReset();
  invoke.mockReset();
  verifyOtp.mockReset();
  rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
    if (name !== 'register_trusted_device') return { data: null, error: null };
    registered.push(args);
    return { data: { id: crypto.randomUUID(), expires_at: '2099-01-01T00:00:00Z' }, error: null };
  });
});

async function storedDevice() {
  const [stored] = await listRememberedProfiles();
  return stored?.device ?? null;
}

describe('zaufany komputer: rejestracja klucza', () => {
  it('nowa rejestracja tworzy nieeksportowalny klucz ECDSA P-384', async () => {
    setRememberIntent(profile.email, true);
    await syncRememberedProfile(profile);

    expect(registered).toHaveLength(1);
    const jwk = registered[0].p_public_key as JsonWebKey;
    expect(jwk.crv).toBe('P-384');
    expect(jwk.x).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(jwk.y).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(jwk).not.toHaveProperty('d');

    const device = await storedDevice();
    expect((device?.key.algorithm as EcKeyAlgorithm).namedCurve).toBe('P-384');
    expect(device?.key.extractable).toBe(false);
  });

  it('ważny klucz P-256 sprzed migracji jest wymieniany na P-384 przy najbliższym wejściu aal2', async () => {
    const legacy = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const legacyId = crypto.randomUUID();
    rows.set(USER_ID, {
      userId: USER_ID,
      email: profile.email,
      fullName: profile.full_name,
      avatarSrc: null,
      lastUsedAt: 1,
      device: { id: legacyId, key: legacy.privateKey, expiresAt: '2099-01-01T00:00:00Z' },
    });

    await syncRememberedProfile(profile); // bez wyboru „Zapamiętaj mnie” (logowanie z profilu)

    expect(registered).toHaveLength(1);
    expect(registered[0].p_replaces).toBe(legacyId);
    expect((registered[0].p_public_key as JsonWebKey).crv).toBe('P-384');
    expect(((await storedDevice())?.key.algorithm as EcKeyAlgorithm).namedCurve).toBe('P-384');
  });

  it('ważny klucz P-384 nie jest rejestrowany ponownie bez wyboru „Zapamiętaj mnie”', async () => {
    setRememberIntent(profile.email, true);
    await syncRememberedProfile(profile);
    await syncRememberedProfile(profile);
    expect(registered).toHaveLength(1);
  });
});

describe('zaufany komputer: podpis wyzwania zgodny z device-login', () => {
  async function signedLogin(device: RememberedProfile['device']) {
    const challenge = 'ab'.repeat(32);
    const bodies: Record<string, string>[] = [];
    invoke.mockImplementation(async (_fn: string, { body }: { body: Record<string, string> }) => {
      bodies.push(body);
      return body.op === 'challenge'
        ? { data: { challenge }, error: null }
        : { data: { token_hash: 'hash' }, error: null };
    });
    verifyOtp.mockResolvedValue({ error: null });
    const remembered: RememberedProfile = {
      userId: USER_ID,
      email: profile.email,
      fullName: profile.full_name,
      avatarSrc: null,
      lastUsedAt: 1,
      device,
    };
    await signInWithTrustedDevice(remembered, '1234');
    const login = bodies.find((b) => b.op === 'login');
    if (!login || !device) throw new Error('brak żądania login');
    return {
      signature: login.signature,
      message: new TextEncoder().encode(`legatto-trusted-device|login|${device.id}|${challenge}`),
    };
  }

  it('podpis kluczem P-384 przechodzi weryfikację funkcji (SHA-384, 96 bajtów)', async () => {
    setRememberIntent(profile.email, true);
    await syncRememberedProfile(profile);
    const device = await storedDevice();
    const jwk = registered[0].p_public_key as JsonWebKey;

    const { signature, message } = await signedLogin(device);
    expect(signature).toHaveLength(128);
    expect(await verifyDeviceSignature(jwk, message, signature)).toBe(true);
    expect(await verifyDeviceSignature({ ...jwk, crv: 'P-256' }, message, signature)).toBe(false);
  });

  it('klucz P-256 sprzed migracji nadal loguje do wygaśnięcia (SHA-256, 64 bajty)', async () => {
    const legacy = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', legacy.publicKey);
    const device = { id: crypto.randomUUID(), key: legacy.privateKey, expiresAt: '2099-01-01T00:00:00Z' };

    const { signature, message } = await signedLogin(device);
    expect(signature).toHaveLength(86);
    expect(await verifyDeviceSignature({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, message, signature)).toBe(true);
  });
});
