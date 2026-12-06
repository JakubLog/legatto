// Weryfikacja podpisu zaufanego komputera (jedyne miejsce z parametrami algorytmu po stronie serwera).
//
// Parametry wynikają z `crv` klucza zapisanego w trusted_devices, nie z żądania. Nowe klucze rejestruje
// tylko P-384 (register_trusted_device, src/lib/trustedDevice.ts); P-256 zostaje wyłącznie do weryfikacji
// kluczy zarejestrowanych przed migracją 20261207120000_trusted_devices_p384.sql - te wiersze wygasają
// same (≤ 30 dni), a przeglądarka wymienia klucz na P-384 przy najbliższym wejściu aal2.
// Nowy algorytm (np. hybryda z ML-DSA) = nowy wpis tutaj, w RPC i w kliencie, bez zmiany protokołu.

export interface DeviceKeyParams {
  hash: 'SHA-256' | 'SHA-384';
  /** Długość podpisu ECDSA w formacie IEEE P1363 (r || s). */
  signatureBytes: number;
  /** Długość współrzędnej x / y JWK w base64url bez paddingu. */
  coordinateChars: number;
  /** Czy register_trusted_device przyjmuje nowe klucze tej krzywej. */
  register: boolean;
}

export const DEVICE_KEY_PARAMS: Record<string, DeviceKeyParams> = {
  'P-384': { hash: 'SHA-384', signatureBytes: 96, coordinateChars: 64, register: true },
  'P-256': { hash: 'SHA-256', signatureBytes: 64, coordinateChars: 43, register: false },
};

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** Podpis `signature` (base64url, P1363) wiadomości `message` kluczem publicznym JWK; każdy błąd = false. */
export async function verifyDeviceSignature(
  publicKey: JsonWebKey | null | undefined,
  message: Uint8Array<ArrayBuffer>,
  signature: string,
): Promise<boolean> {
  const crv = publicKey?.crv;
  if (publicKey?.kty !== 'EC' || 'd' in publicKey || !crv || !Object.prototype.hasOwnProperty.call(DEVICE_KEY_PARAMS, crv)) {
    return false;
  }
  const params = DEVICE_KEY_PARAMS[crv];
  if (signature.length !== Math.ceil((params.signatureBytes * 4) / 3) || !BASE64URL_RE.test(signature)) return false;
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv, x: publicKey.x, y: publicKey.y, ext: true },
      { name: 'ECDSA', namedCurve: crv },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify({ name: 'ECDSA', hash: params.hash }, key, base64UrlToBytes(signature), message);
  } catch (err) {
    console.error('device-login signature check error', err instanceof Error ? err.name : 'unknown');
    return false;
  }
}
