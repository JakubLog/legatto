import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXPECTED_GROUP, negotiatedGroup } from './tls-group.mjs';

const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../../package.json'), 'utf8')) as {
  engines?: { node?: string };
  packageManager?: string;
};

describe('runtime Node: hybrydowa wymiana kluczy TLS', () => {
  it('package.json przypina Node >= 24.7 (OpenSSL 3.5, X25519MLKEM768) - także dla Vercela', () => {
    expect(pkg.engines?.node).toBe('>=24.7');
    const [major, minor] = process.versions.node.split('.').map(Number);
    expect(major > 24 || (major === 24 && minor >= 7)).toBe(true);
  });

  it('pnpm z corepack przypięty skrótem sha512 (nie tylko podpisem rejestru npm, ECDSA P-256)', () => {
    expect(pkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}$/);
  });

  it(`domyślne uzgodnienie TLS 1.3 wybiera ${EXPECTED_GROUP}`, async () => {
    expect(await negotiatedGroup()).toEqual({ protocol: 'TLSv1.3', group: EXPECTED_GROUP });
  });
});
