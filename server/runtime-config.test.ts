import { describe, expect, it } from 'vitest';

import { buildRuntimeConfig } from './runtime-config';

const SELFHOST = {
  LEGATTO_TARGET: 'selfhost',
  ADMIN_ORIGIN: 'https://admin.app.example.pl',
  CRM_ORIGIN: 'https://app.example.pl/',
  SITE_ORIGIN: ' https://example.pl ',
};

describe('buildRuntimeConfig: originy hostów biura', () => {
  it('VPS: originy z env kontenera, znormalizowane', () => {
    const config = buildRuntimeConfig(SELFHOST, { version: '1.0.0', surface: 'admin' });
    expect(config).toMatchObject({
      surface: 'admin',
      adminOrigin: 'https://admin.app.example.pl',
      crmOrigin: 'https://app.example.pl',
      siteOrigin: 'https://example.pl',
    });
  });

  it('VPS bez nowych zmiennych (starszy pakiet biura): null zamiast zgadywania', () => {
    const config = buildRuntimeConfig({ LEGATTO_TARGET: 'selfhost', ADMIN_ORIGIN: 'https://admin.app.example.pl' }, { version: '1.0.0' });
    expect(config.crmOrigin).toBeNull();
    expect(config.siteOrigin).toBeNull();
  });

  it.each(['CRM_ORIGIN', 'SITE_ORIGIN'])('%s bez https albo niepoprawny = błąd z nazwą zmiennej', (name) => {
    expect(() => buildRuntimeConfig({ ...SELFHOST, [name]: 'http://app.example.pl' }, { version: '1.0.0' })).toThrow(name);
    expect(() => buildRuntimeConfig({ ...SELFHOST, [name]: 'nie adres' }, { version: '1.0.0' })).toThrow(name);
  });

  it('Vercel: bez powierzchni i hostów biura, nawet gdy zmienne są ustawione', () => {
    const config = buildRuntimeConfig({ ...SELFHOST, LEGATTO_TARGET: undefined }, { version: '1.0.0', surface: 'admin' });
    expect(config).toMatchObject({ surface: null, adminOrigin: null, crmOrigin: null, siteOrigin: null });
  });
});
