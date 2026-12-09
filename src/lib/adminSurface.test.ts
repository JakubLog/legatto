import { describe, expect, it } from 'vitest';

import { adminUrl, consoleUrl, crmUrl, isAdminSurface, isAdminSurfaceRequired } from './adminSurface';

describe('isAdminSurfaceRequired', () => {
  it('wymaga panelu tylko na powierzchni crm', () => {
    expect(isAdminSurfaceRequired({ surface: 'crm', adminOrigin: 'https://admin.app.example.pl' })).toBe(true);
    expect(isAdminSurfaceRequired({ surface: 'admin', adminOrigin: 'https://admin.app.example.pl' })).toBe(false);
    expect(isAdminSurfaceRequired({ surface: null, adminOrigin: null })).toBe(false);
  });
});

describe('isAdminSurface (strona startowa zamiast strony głównej, baner trybu administratora)', () => {
  it('tylko na powierzchni admin', () => {
    expect(isAdminSurface({ surface: 'admin' })).toBe(true);
    expect(isAdminSurface({ surface: 'crm' })).toBe(false);
    expect(isAdminSurface({ surface: null })).toBe(false);
  });
});

describe('crmUrl', () => {
  it('dokleja ścieżkę do originu CRM', () => {
    expect(crmUrl('/biuro/kontakty?q=1', { crmOrigin: 'https://app.example.pl/' })).toBe(
      'https://app.example.pl/biuro/kontakty?q=1',
    );
  });

  it('zwraca null bez originu CRM', () => {
    expect(crmUrl('/biuro', { crmOrigin: null })).toBeNull();
  });
});

describe('adminUrl', () => {
  const config = { surface: 'crm' as const, adminOrigin: 'https://admin.app.example.pl' };

  it('dokleja ścieżkę do originu panelu', () => {
    expect(adminUrl('/biuro/admin/eksport-danych', config)).toBe(
      'https://admin.app.example.pl/biuro/admin/eksport-danych',
    );
  });

  it('normalizuje ukośniki', () => {
    expect(adminUrl('biuro', { ...config, adminOrigin: 'https://admin.app.example.pl/' })).toBe(
      'https://admin.app.example.pl/biuro',
    );
  });

  it('zwraca null bez originu panelu (Vercel)', () => {
    expect(adminUrl('/biuro', { surface: null, adminOrigin: null })).toBeNull();
  });
});

describe('consoleUrl', () => {
  it('wskazuje /console/ na hoście panelu administracyjnego', () => {
    expect(consoleUrl({ surface: 'crm', adminOrigin: 'https://admin.app.example.pl' })).toBe(
      'https://admin.app.example.pl/console/',
    );
    expect(consoleUrl({ surface: 'admin', adminOrigin: 'https://admin.app.example.pl/' })).toBe(
      'https://admin.app.example.pl/console/',
    );
  });

  it('zwraca null bez originu panelu (Vercel)', () => {
    expect(consoleUrl({ surface: null, adminOrigin: null })).toBeNull();
  });
});
