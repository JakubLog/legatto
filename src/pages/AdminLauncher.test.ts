import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { rootIndex } from '@/lib/adminSurface';
import AdminLauncher from './AdminLauncher';

function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
}

describe('AdminLauncher', () => {
  it('prowadzi do CRM, CRM w trybie administratora, panelu biura i strony posła z konfiguracji', () => {
    const html = renderToStaticMarkup(
      createElement(AdminLauncher, {
        config: {
          crmOrigin: 'https://app.example.pl',
          adminOrigin: 'https://admin.app.example.pl',
          siteOrigin: 'https://example.pl',
        },
      }),
    );
    expect(hrefs(html)).toEqual([
      'https://app.example.pl/biuro',
      'https://admin.app.example.pl/biuro',
      'https://admin.app.example.pl/console/',
      'https://example.pl/',
    ]);
  });

  it('pomija odnośniki bez originu (pakiet biura bez CRM_ORIGIN/SITE_ORIGIN)', () => {
    const html = renderToStaticMarkup(
      createElement(AdminLauncher, {
        config: { crmOrigin: null, adminOrigin: 'https://admin.app.example.pl', siteOrigin: null },
      }),
    );
    expect(hrefs(html)).toEqual(['https://admin.app.example.pl/biuro', 'https://admin.app.example.pl/console/']);
  });
});

describe('strona / według hosta (App.tsx)', () => {
  it('admin.app: rozdzielnik adresów biura', () => {
    expect(rootIndex({ surface: 'admin' })).toEqual({ kind: 'launcher' });
  });

  it('app.<domena> (crm): od razu CRM pod /biuro, nie publiczna strona główna', () => {
    expect(rootIndex({ surface: 'crm' })).toEqual({ kind: 'redirect', to: '/biuro' });
  });

  it('Vercel (bez powierzchni): publiczna strona główna', () => {
    expect(rootIndex({ surface: null })).toEqual({ kind: 'public' });
  });
});
