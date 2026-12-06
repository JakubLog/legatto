import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import vectors from '../../packages/public-submission/test/vectors.json';
import {
  FORM_PLAINTEXT_SIZE,
  formKeyPublic,
  formKeyRandomSecret,
  fromBase64,
  keyId,
  sealOpen,
  SLOT_FORM,
  toBase64,
  unpad,
  type SubmissionForm,
} from '../../packages/public-submission/src/index';
import { sealedSubmissionStrategy } from './publicSubmission';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const form = vectors.submission.plaintext.form as SubmissionForm;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('sealedSubmissionStrategy (LGF2 w przeglądarce)', () => {
  it('szyfruje kluczem z /data/form-key.json; biuro otwiera ct, ref = SHA-256(ct)', async () => {
    const posted: { kid: string; ct: string; v: number }[] = [];
    const strategy = sealedSubmissionStrategy('sitekey', {
      host: () => 'Jan-Kowalski.pl',
      fetch: async (url, init) => {
        if (url === '/data/form-key.json') return json(200, vectors.form_key);
        posted.push(JSON.parse(String(init?.body)));
        return json(202, { ref: 'not-a-ref' });
      },
    });
    const { ref } = await strategy.submit(form, 'turnstile-token', '');
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ v: 2, kid: vectors.keys.office_kid, turnstile: 'turnstile-token', hp: '' });
    const ct = fromBase64(posted[0].ct);
    expect(ref).toBe(createHash('sha256').update(ct).digest('hex').slice(0, 8));
    const plaintext = JSON.parse(
      new TextDecoder().decode(unpad(sealOpen(ct, fromBase64(vectors.keys.office_seed), SLOT_FORM), FORM_PLAINTEXT_SIZE)),
    );
    expect(plaintext).toMatchObject({ v: 1, kind: 'submission', site: 'jan-kowalski.pl', form });
  });

  it('409 stale_key: przeładowanie klucza i ponowienie nowym kluczem; klucz z niepasującym kid = błąd', async () => {
    const newSeed = formKeyRandomSecret();
    const newPublic = formKeyPublic(newSeed);
    const newKey = { v: 2, kid: keyId(newPublic), alg: 'xwing', pub: toBase64(newPublic) };
    const keys = [vectors.form_key, newKey];
    const posted: { kid: string; ct: string }[] = [];
    const strategy = sealedSubmissionStrategy('sitekey', {
      host: () => 'jan-kowalski.pl',
      fetch: async (url, init) => {
        if (url === '/data/form-key.json') return json(200, keys.shift());
        posted.push(JSON.parse(String(init?.body)));
        return posted.length === 1 ? json(409, { error: 'stale_key' }) : json(202, {});
      },
    });
    await strategy.submit(form, 't', '');
    expect(posted.map((p) => p.kid)).toEqual([vectors.keys.office_kid, newKey.kid]);
    expect(() => sealOpen(fromBase64(posted[1].ct), newSeed, SLOT_FORM)).not.toThrow();

    const broken = sealedSubmissionStrategy('sitekey', {
      host: () => 'jan-kowalski.pl',
      fetch: async () => json(200, { ...vectors.form_key, kid: '0'.repeat(16) }),
    });
    await expect(broken.submit(form, 't', '')).rejects.toThrow(/Nie udało się wysłać/);
  });
});

describe('bundle wyspy formularza (przeglądarka)', () => {
  it('zawiera X-Wing, nie zawiera ML-DSA; kod @noble w budżecie', async () => {
    const result = await build({
      stdin: { contents: "export { sealedSubmissionStrategy } from './src/lib/publicSubmission';", resolveDir: ROOT, loader: 'ts' },
      bundle: true,
      minify: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      metafile: true,
      alias: { '@': join(ROOT, 'src') },
      logLevel: 'silent',
    });
    const inputs = Object.entries(Object.values(result.metafile.outputs)[0].inputs);
    const bundled = (re: RegExp) => inputs.some(([path, info]) => re.test(path) && info.bytesInOutput > 0);
    expect(bundled(/@noble\/post-quantum\/ml-kem\.js$/)).toBe(true);
    expect(bundled(/@noble\/post-quantum\/hybrid\.js$/)).toBe(true);
    expect(bundled(/@noble\/ciphers\/chacha\.js$/)).toBe(true);
    // Podpisy (HS1) są tylko po stronie Workera i biura - nie trafiają do przeglądarki.
    expect(bundled(/@noble\/post-quantum\/ml-dsa\.js$/)).toBe(false);
    const nobleBytes = inputs.filter(([path]) => path.includes('@noble/')).reduce((sum, [, info]) => sum + info.bytesInOutput, 0);
    expect(nobleBytes).toBeLessThan(72_000);
  });
});
