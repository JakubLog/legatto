import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { POLICY_FILE, selfhostAuthPolicy, serializePolicy } from './auth-policy.mjs';
import { PASSWORD_REQUIRED_CHARACTERS, weakJwksKeys } from './policy.mjs';

describe('supabase/selfhost/auth-policy.json', () => {
  it('jest zgodny z policy.mjs (node scripts/instances/auth-policy.mjs --write)', () => {
    expect(fs.readFileSync(POLICY_FILE, 'utf8')).toBe(serializePolicy(selfhostAuthPolicy()));
  });

  it('trzyma wartości runtime GoTrue (czasy jako Go duration, znaki hasła po dekodowaniu JS)', () => {
    const { env, origin_env: originEnv } = selfhostAuthPolicy();
    expect(env.GOTRUE_SESSIONS_TIMEBOX).toBe('720h');
    expect(env.GOTRUE_SESSIONS_INACTIVITY_TIMEOUT).toBe('168h');
    expect(env.GOTRUE_PASSWORD_REQUIRED_CHARACTERS).toBe(PASSWORD_REQUIRED_CHARACTERS);
    expect(env.GOTRUE_PASSWORD_REQUIRED_CHARACTERS).toContain("'\\\\:\"");
    expect(env.GOTRUE_DISABLE_SIGNUP).toBe('true');
    expect(originEnv.GOTRUE_URI_ALLOW_LIST).toBe('{origin}/login,{admin_origin}/login');
  });
});

describe('weakJwksKeys (doctor.mjs: klucze podpisu JWT sesji instancji Cloud)', () => {
  const rsa = (bits: number) => ({ kty: 'RSA', kid: `rsa${bits}`, alg: 'RS256', n: Buffer.alloc(bits / 8, 1).toString('base64url'), e: 'AQAB' });

  it('pusty JWKS (tylko sekret HS256) jest w porządku', () => {
    expect(weakJwksKeys({ keys: [] })).toEqual([]);
  });

  it('EC P-256 / ES256 i Ed25519 są klasyczne (lista NSA CNSA 2.0) - do rotacji na HS256', () => {
    expect(weakJwksKeys({ keys: [{ kty: 'EC', crv: 'P-256', alg: 'ES256', kid: 'a' }] })).toEqual(['a (EC P-256)']);
    expect(weakJwksKeys({ keys: [{ kty: 'OKP', crv: 'Ed25519', kid: 'b' }] })).toEqual(['b (OKP Ed25519)']);
  });

  it('RSA krótsze niż 3072 bity jest słabe, 3072+ dopuszczalne przejściowo', () => {
    expect(weakJwksKeys({ keys: [rsa(2048), rsa(3072)] })).toEqual(['rsa2048 (RSA 2048)']);
  });

  it('nieczytelna odpowiedź to błąd, nie „brak kluczy”', () => {
    expect(() => weakJwksKeys(null)).toThrow();
    expect(() => weakJwksKeys({ keys: 'x' })).toThrow();
  });
});
