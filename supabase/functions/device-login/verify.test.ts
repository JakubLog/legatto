import { describe, expect, it } from 'vitest';
import { DEVICE_KEY_PARAMS, verifyDeviceSignature } from './verify';

const message = new TextEncoder().encode('legatto-trusted-device|login|00000000-0000-4000-8000-000000000000|' + 'ab'.repeat(32));

async function keyPair(namedCurve: 'P-256' | 'P-384') {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { privateKey: pair.privateKey, jwk: { kty, crv, x, y } as JsonWebKey };
}

async function sign(privateKey: CryptoKey, hash: string, data = message) {
  return Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash }, privateKey, data)).toString('base64url');
}

describe('verifyDeviceSignature (device-login)', () => {
  it('P-384 / SHA-384: poprawny podpis 96 B (128 znaków base64url) przechodzi', async () => {
    const { privateKey, jwk } = await keyPair('P-384');
    const signature = await sign(privateKey, 'SHA-384');
    expect(signature).toHaveLength(128);
    expect(await verifyDeviceSignature(jwk, message, signature)).toBe(true);
  });

  it('P-384: podpis innej treści, skrót SHA-256 albo obcięty podpis są odrzucane', async () => {
    const { privateKey, jwk } = await keyPair('P-384');
    const other = new TextEncoder().encode('legatto-trusted-device|forget|x|y');
    expect(await verifyDeviceSignature(jwk, message, await sign(privateKey, 'SHA-384', other))).toBe(false);
    expect(await verifyDeviceSignature(jwk, message, await sign(privateKey, 'SHA-256'))).toBe(false);
    const good = await sign(privateKey, 'SHA-384');
    expect(await verifyDeviceSignature(jwk, message, good.slice(0, 86))).toBe(false);
    expect(await verifyDeviceSignature(jwk, message, good + 'AA')).toBe(false);
  });

  it('P-256 / SHA-256 (klucze sprzed migracji) działa do wygaśnięcia wiersza', async () => {
    const { privateKey, jwk } = await keyPair('P-256');
    const signature = await sign(privateKey, 'SHA-256');
    expect(signature).toHaveLength(86);
    expect(await verifyDeviceSignature(jwk, message, signature)).toBe(true);
  });

  it('parametry wynikają z `crv` zapisanego klucza, nie z długości podpisu', async () => {
    const p256 = await keyPair('P-256');
    const p384 = await keyPair('P-384');
    // Podpis P-384 przy kluczu P-256 (i odwrotnie) - zła długość dla krzywej z JWK.
    expect(await verifyDeviceSignature(p256.jwk, message, await sign(p384.privateKey, 'SHA-384'))).toBe(false);
    expect(await verifyDeviceSignature(p384.jwk, message, await sign(p256.privateKey, 'SHA-256'))).toBe(false);
  });

  it('nieznana krzywa, inny kty, składowa prywatna albo zły base64url → false', async () => {
    const { privateKey, jwk } = await keyPair('P-384');
    const signature = await sign(privateKey, 'SHA-384');
    expect(await verifyDeviceSignature({ ...jwk, crv: 'P-521' }, message, signature)).toBe(false);
    expect(await verifyDeviceSignature({ ...jwk, kty: 'OKP' }, message, signature)).toBe(false);
    expect(await verifyDeviceSignature({ ...jwk, d: 'AAAA' }, message, signature)).toBe(false);
    expect(await verifyDeviceSignature(jwk, message, signature.replace(/.$/, '+'))).toBe(false);
    expect(await verifyDeviceSignature(null, message, signature)).toBe(false);
  });

  it('nowe rejestracje: tylko P-384 (P-256 wyłącznie do weryfikacji starych kluczy)', () => {
    expect(DEVICE_KEY_PARAMS['P-384']).toEqual({ hash: 'SHA-384', signatureBytes: 96, coordinateChars: 64, register: true });
    expect(DEVICE_KEY_PARAMS['P-256']).toEqual({ hash: 'SHA-256', signatureBytes: 64, coordinateChars: 43, register: false });
    expect(Object.entries(DEVICE_KEY_PARAMS).filter(([, p]) => p.register).map(([crv]) => crv)).toEqual(['P-384']);
  });
});
