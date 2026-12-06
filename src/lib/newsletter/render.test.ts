import { describe, expect, it } from 'vitest';

import { renderNewsletter, renderNewsletterPlain } from './render';
import { DEFAULT_TEMPLATE, NEWSLETTER_FIRST_NAME_TOKEN, NEWSLETTER_UNSUBSCRIBE_TOKEN, type NewsletterTemplate } from './types';

const identity = { mp_name: 'Jan Kowalski', mp_title: '', mp_gender: 'm' as const };
const SHA = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const STORAGE_URL = `https://app.example.pl/storage/v1/object/public/newsletter-assets/7d9f6a5e-1111-4222-8333-944455556666/${SHA}.jpg`;
const LEGACY_URL = 'https://app.example.pl/storage/v1/object/public/newsletter-assets/u/1700000000000-foto.jpg';

const template: NewsletterTemplate = {
  ...DEFAULT_TEMPLATE,
  subject: 'Test',
  sections: ['lead', 'gallery'],
  header: { ...DEFAULT_TEMPLATE.header, avatar_url: STORAGE_URL },
  lead: { ...DEFAULT_TEMPLATE.lead, title: 'Temat', image_url: STORAGE_URL },
  gallery: { ...DEFAULT_TEMPLATE.gallery, images: [{ url: LEGACY_URL }] },
};

describe('renderNewsletter ze stroną posła', () => {
  const site = 'https://jan-kowalski.pl';

  it('mail: czcionka i obrazy sha256 ze strony posła, starsze obrazy bez zmian', () => {
    const html = renderNewsletter(template, { identity, publicSiteUrl: site, webUrl: `${site}/n/abcdefghijklmnop` });
    expect(html).toContain(`url('${site}/fonts/newsletter/source-sans-3-latin-wght-normal.woff2')`);
    expect(html).toContain(`src="${site}/n/a/${SHA}.jpg"`);
    expect(html).not.toContain(`newsletter-assets/7d9f6a5e`);
    expect(html).toContain(LEGACY_URL);
  });

  it('wersja online: względna czcionka, obrazy /n/a/ (generator kopiuje je z bucketu)', () => {
    const html = renderNewsletter(template, { identity, mode: 'web', publicSiteUrl: `${site}/` });
    expect(html).toContain(`url('/fonts/newsletter/`);
    expect(html).toContain(`${site}/n/a/${SHA}.jpg`);
  });

  it('wersja online bez strony posła zostaje przy URL-ach Storage', () => {
    const html = renderNewsletter(template, { identity, mode: 'web' });
    expect(html).toContain(STORAGE_URL);
    expect(html).not.toContain('/n/a/');
  });
});

describe('neutralne tokeny dostawcy newslettera', () => {
  const site = 'https://jan-kowalski.pl';
  const webUrl = `${site}/n/abcdefghijklmnop`;

  it('mail i plain text: token imienia i adresu wypisu, bez tagów GetResponse', () => {
    const html = renderNewsletter(template, { identity, webUrl, publicSiteUrl: site });
    expect(html).toContain(`Cześć, ${NEWSLETTER_FIRST_NAME_TOKEN}!`);
    expect(html).toContain(`href="${NEWSLETTER_UNSUBSCRIBE_TOKEN}"`);
    const plain = renderNewsletterPlain(template, webUrl);
    expect(plain).toContain(`Cześć, ${NEWSLETTER_FIRST_NAME_TOKEN}!`);
    expect(plain).toContain(`Wypisz się: ${NEWSLETTER_UNSUBSCRIBE_TOKEN}`);
    for (const out of [html, plain]) {
      expect(out).not.toContain('[[firstname]]');
      expect(out).not.toContain('[[remove]]');
    }
  });

  it('szablon zapisany ze starym tagiem GR dostaje neutralny token', () => {
    const legacy = { ...template, header: { ...template.header, greeting_first_token: '[[firstname]]' } };
    expect(renderNewsletter(legacy, { identity, webUrl, publicSiteUrl: site })).toContain(
      `Cześć, ${NEWSLETTER_FIRST_NAME_TOKEN}!`,
    );
    expect(renderNewsletterPlain(legacy, webUrl)).toContain(`Cześć, ${NEWSLETTER_FIRST_NAME_TOKEN}!`);
  });

  it('wersja online bez tokenów', () => {
    const html = renderNewsletter(template, { identity, mode: 'web' });
    expect(html).toContain('Cześć!');
    expect(html).not.toContain('{{LEGATTO_');
  });
});
