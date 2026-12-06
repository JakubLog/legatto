#!/usr/bin/env node
// Grupa wymiany kluczy TLS 1.3, którą runtime Node wybiera domyślnie (bez ecdhCurve w kodzie aplikacji).
// Połączenia wychodzące api/ i server/ (Cloudflare, Resend, dostawcy AI, Supabase) są hybrydowe
// postkwantowo tylko wtedy, gdy Node (OpenSSL >= 3.5) oferuje X25519MLKEM768 jako pierwszą grupę.
// Sprawdzenie bez sieci: uzgadnianie TLS 1.3 z PSK na 127.0.0.1, obie strony z ustawieniami domyślnymi.
//
//   node scripts/ci/tls-group.mjs
//   docker run --rm -i --network none <obraz node> --input-type=module - < scripts/ci/tls-group.mjs
//
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';

export const EXPECTED_GROUP = 'X25519MLKEM768';

export async function negotiatedGroup() {
  const psk = Buffer.alloc(32, 7);
  const server = tls.createServer({ pskCallback: () => psk, minVersion: 'TLSv1.3' }, (s) => s.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const socket = tls.connect({
      host: '127.0.0.1',
      port: server.address().port,
      minVersion: 'TLSv1.3',
      checkServerIdentity: () => undefined,
      pskCallback: () => ({ psk, identity: 'legatto-tls-group' }),
    });
    try {
      await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
      });
      return { protocol: socket.getProtocol(), group: socket.getEphemeralKeyInfo()?.name ?? null };
    } finally {
      socket.destroy();
    }
  } finally {
    server.close();
  }
}

// Uruchomienie bezpośrednie albo ze standardowego wejścia (`node -`); import z testu nic nie wypisuje.
const entry = process.argv[1];
if (!entry || entry === '-' || import.meta.url === pathToFileURL(entry).href) {
  const { protocol, group } = await negotiatedGroup();
  const line = `node ${process.version}, OpenSSL ${process.versions.openssl}: ${protocol}, grupa ${group ?? 'brak'}`;
  if (group === EXPECTED_GROUP) {
    console.log(`tls-group: OK ${line}`);
  } else {
    console.error(`tls-group: FAIL ${line} (oczekiwano ${EXPECTED_GROUP}; Node >= 24.7 z OpenSSL >= 3.5)`);
    process.exitCode = 1;
  }
}
