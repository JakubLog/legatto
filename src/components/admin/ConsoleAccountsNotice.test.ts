import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { accountsManagedInConsole, consolePeopleUrl } from '@/lib/adminSurface';
import { ConsoleAccountsNotice } from './ConsoleAccountsNotice';

describe('zakładanie kont w instalacji biurowej', () => {
  it('konta zakłada panel biura na obu hostach VPS, na Vercelu CRM', () => {
    expect(accountsManagedInConsole({ surface: 'crm' })).toBe(true);
    expect(accountsManagedInConsole({ surface: 'admin' })).toBe(true);
    expect(accountsManagedInConsole({ surface: null })).toBe(false);
  });

  it('odsyła do Osób w panelu biura', () => {
    expect(consolePeopleUrl({ surface: 'crm', adminOrigin: 'https://admin.app.example.pl/' })).toBe(
      'https://admin.app.example.pl/console/osoby',
    );
    expect(consolePeopleUrl({ surface: null, adminOrigin: null })).toBeNull();
  });

  it('ConsoleAccountsNotice: komunikat i odnośnik do panelu', () => {
    const html = renderToStaticMarkup(
      createElement(ConsoleAccountsNotice, { config: { surface: 'crm', adminOrigin: 'https://admin.app.example.pl' } }),
    );
    expect(html).toContain('Konta zakłada się w panelu biura → Osoby');
    expect(html).toContain('href="https://admin.app.example.pl/console/osoby"');
  });

  it('ConsoleAccountsNotice bez hosta panelu: sam komunikat', () => {
    const html = renderToStaticMarkup(createElement(ConsoleAccountsNotice, { config: { surface: 'crm', adminOrigin: null } }));
    expect(html).toContain('Konta zakłada się w panelu biura');
    expect(html).not.toContain('href=');
  });
});
