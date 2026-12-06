import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// scripts/instances/backup.sh z atrapami pg_dump / pg_restore / psql / age w PATH:
// każde wywołanie dopisuje do calls.log nazwę, argumenty oraz PGSSLMODE i PGSSLROOTCERT.
const SCRIPT = path.join(import.meta.dirname, 'backup.sh');
const PQ_RECIPIENT = `age1pq1${'q'.repeat(1952)}`;
const X25519_RECIPIENT = 'age1qzwa7s0000000000000000000000000000000000000000000000000000';

const FAKE = `#!/usr/bin/env bash
name=$(basename "$0")
args=$*
printf '%s|%s|%s|%s\\n' "$name" "\${args//$'\\n'/ }" "\${PGSSLMODE:-}" "\${PGSSLROOTCERT:-}" >>"$FAKE_LOG"
case "$name" in
  age)
    if [[ "$1" == "--version" ]]; then echo "$FAKE_AGE_VERSION"; exit 0; fi
    out=""; prev=""
    for a in "$@"; do [[ "$prev" == "--output" ]] && out=$a; prev=$a; done
    if [[ "$1" == "--encrypt" ]]; then cat >"$out"; else echo dump >"$out"; fi ;;
  pg_dump) echo DUMP ;;
  pg_restore)
    if [[ " $* " == *" --list "* ]]; then
      echo '1; 2 3 EXTENSION - pg_cron'
      echo '4; 5 6 TABLE DATA auth users postgres'
      echo '7; 8 9 TABLE public cases postgres'
      echo '10; 11 12 ACL public cases postgres'
    fi ;;
  psql) [[ " $* " == *" --tuples-only "* ]] && echo f ;;
esac
exit 0
`;

let dir: string;
let log: string;
let caCert: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legatto-backup-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['age', 'pg_dump', 'pg_restore', 'psql']) {
    fs.writeFileSync(path.join(bin, name), FAKE, { mode: 0o755 });
  }
  log = path.join(dir, 'calls.log');
  fs.writeFileSync(log, '');
  caCert = path.join(dir, 'prod-ca-2021.crt');
  fs.writeFileSync(caCert, 'CA');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(args: string[], env: Record<string, string>) {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`,
      FAKE_LOG: log,
      FAKE_AGE_VERSION: 'v1.3.2',
      ...env,
    },
  });
  const calls = fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, argv, sslmode, rootcert] = line.split('|');
      return { name, argv, sslmode, rootcert };
    });
  return { status: result.status, stderr: result.stderr, stdout: result.stdout, calls };
}

const DB_URL = 'postgresql://postgres.ref@aws-0-eu-west-1.pooler.supabase.com:5432/postgres';

function dump(env: Record<string, string>) {
  return run(['dump', path.join(dir, 'out')], {
    BACKUP_DB_URL: DB_URL,
    BACKUP_AGE_RECIPIENT: PQ_RECIPIENT,
    PGSSLROOTCERT: caCert,
    ...env,
  });
}

describe('backup.sh dump', () => {
  it('odrzuca odbiorcę age X25519 (age1…) przed pg_dump', () => {
    const { status, stderr, calls } = dump({ BACKUP_AGE_RECIPIENT: X25519_RECIPIENT });
    expect(status).toBe(2);
    expect(stderr).toContain('age-keygen -pq');
    expect(calls.some((c) => c.name === 'pg_dump')).toBe(false);
  });

  it('odrzuca odbiorcę spoza alfabetu bech32 i wielu odbiorców', () => {
    expect(dump({ BACKUP_AGE_RECIPIENT: `${PQ_RECIPIENT}b` }).status).toBe(2);
    expect(dump({ BACKUP_AGE_RECIPIENT: `${PQ_RECIPIENT} ${X25519_RECIPIENT}` }).status).toBe(2);
  });

  it('odbiorca age1pq1…: szyfruje tylko do niego, pg_dump z verify-full i CA', () => {
    const { status, calls } = dump({});
    expect(status).toBe(0);
    const pgDump = calls.find((c) => c.name === 'pg_dump');
    expect(pgDump).toMatchObject({ sslmode: 'verify-full', rootcert: caCert });
    const encrypt = calls.find((c) => c.name === 'age' && c.argv.startsWith('--encrypt'));
    expect(encrypt?.argv).toMatch(new RegExp(`^--encrypt --recipient ${PQ_RECIPIENT} --output `));
    const out = fs.readdirSync(path.join(dir, 'out'));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^instancja-\d{8}T\d{6}Z\.dump\.age$/);
  });

  it('PGSSLMODE z otoczenia nie obniża weryfikacji', () => {
    const { calls } = dump({ PGSSLMODE: 'prefer' });
    expect(calls.find((c) => c.name === 'pg_dump')?.sslmode).toBe('verify-full');
  });

  it('wymaga PGSSLROOTCERT (istniejący plik CA Supabase)', () => {
    for (const env of [{ PGSSLROOTCERT: '' }, { PGSSLROOTCERT: path.join(dir, 'brak.crt') }]) {
      const { status, calls } = dump(env);
      expect(status).toBe(2);
      expect(calls.some((c) => c.name === 'pg_dump')).toBe(false);
    }
  });

  it.each([
    ['sslmode', `${DB_URL}?sslmode=require`],
    ['alias ssl=true', `${DB_URL}?ssl=true`],
    ['nazwa kodowana procentowo', `${DB_URL}?%73slmode=disable`],
    ['inny parametr', `${DB_URL}?application_name=x`],
    ['format klucz=wartość', 'host=aws-0-eu-west-1.pooler.supabase.com user=postgres.ref sslmode=disable'],
  ])('odrzuca adres bazy z parametrami (%s; parametr wygrywa z PGSSLMODE)', (_, url) => {
    const { status, calls } = dump({ BACKUP_DB_URL: url });
    expect(status).toBe(2);
    expect(calls.some((c) => c.name === 'pg_dump')).toBe(false);
  });

  it('wymaga age ≥ 1.3 (natywny odbiorca age1pq1)', () => {
    const { status, calls } = dump({ FAKE_AGE_VERSION: 'v1.2.1' });
    expect(status).toBe(2);
    expect(calls.some((c) => c.name === 'pg_dump')).toBe(false);
  });
});

describe('backup.sh restore', () => {
  it('pg_restore i psql łączą się z verify-full i CA; tożsamość age dowolna (stare archiwa)', () => {
    const archive = path.join(dir, 'stara.dump.age');
    fs.writeFileSync(archive, 'x');
    const { status, calls } = run(['restore', archive], {
      RESTORE_DB_URL: DB_URL,
      BACKUP_AGE_IDENTITY: path.join(dir, 'x25519-identity.txt'),
      PGSSLROOTCERT: caCert,
      PGSSLMODE: 'disable',
    });
    expect(status).toBe(0);
    const db = calls.filter((c) => c.name === 'psql' || (c.name === 'pg_restore' && c.argv.includes('--dbname')));
    expect(db.length).toBeGreaterThan(3);
    for (const call of db) expect(call).toMatchObject({ sslmode: 'verify-full', rootcert: caCert });
  });

  it('wymaga PGSSLROOTCERT', () => {
    const archive = path.join(dir, 'stara.dump.age');
    fs.writeFileSync(archive, 'x');
    const { status, calls } = run(['restore', archive], {
      RESTORE_DB_URL: DB_URL,
      BACKUP_AGE_IDENTITY: path.join(dir, 'id.txt'),
    });
    expect(status).toBe(2);
    expect(calls.some((c) => c.name === 'pg_restore' || c.name === 'psql')).toBe(false);
  });

  it('odrzuca adres bazy z parametrami', () => {
    const archive = path.join(dir, 'stara.dump.age');
    fs.writeFileSync(archive, 'x');
    const { status, calls } = run(['restore', archive], {
      RESTORE_DB_URL: `${DB_URL}?ssl=true`,
      BACKUP_AGE_IDENTITY: path.join(dir, 'id.txt'),
      PGSSLROOTCERT: caCert,
    });
    expect(status).toBe(2);
    expect(calls.some((c) => c.name === 'pg_restore' || c.name === 'psql' || c.name === 'age')).toBe(false);
  });
});
