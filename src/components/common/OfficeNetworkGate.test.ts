import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { OfficeNetworkBanner, OfficeNetworkGate, OfficeOfflineScreen } from './OfficeNetworkGate';

const config = (surface: 'crm' | 'admin' | null) => ({
  surface,
  supabaseUrl: surface ? 'https://app.example.pl' : 'https://ref.supabase.co',
  supabaseAnonKey: 'anon',
  siteOrigin: surface ? 'https://example.pl' : null,
});

const child = createElement('p', null, 'CRM');

describe('OfficeNetworkGate', () => {
  it('Vercel: od razu aplikacja, bez sprawdzania sieci', () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const html = renderToStaticMarkup(createElement(OfficeNetworkGate, { config: config(null), fetchImpl, children: child }));
    expect(html).toBe('<p>CRM</p>');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('VPS: przed wynikiem sprawdzenia ani logowania, ani aplikacji', () => {
    const html = renderToStaticMarkup(createElement(OfficeNetworkGate, { config: config('crm'), children: child }));
    expect(html).not.toContain('CRM</p>');
    expect(html).toContain('Sprawdzam połączenie z biurem');
  });
});

describe('OfficeOfflineScreen', () => {
  it('mówi, co włączyć, i pozwala sprawdzić ponownie', () => {
    const html = renderToStaticMarkup(
      createElement(OfficeOfflineScreen, { vpnHost: 'vpn.example.pl', checking: false, onRetry: () => {} }),
    );
    expect(html).toContain('Brak połączenia z siecią biura');
    expect(html).toContain('Tailscale');
    expect(html).toContain('vpn.example.pl');
    expect(html).toContain('Spróbuj ponownie');
  });

  it('bez znanej domeny: bez nazwy sieci', () => {
    const html = renderToStaticMarkup(createElement(OfficeOfflineScreen, { vpnHost: null, checking: true, onRetry: () => {} }));
    expect(html).not.toContain('(sieć');
    expect(html).toContain('disabled');
  });
});

describe('OfficeNetworkBanner', () => {
  it('nieblokujący komunikat z ponowieniem', () => {
    const html = renderToStaticMarkup(
      createElement(OfficeNetworkBanner, { vpnHost: 'vpn.example.pl', checking: false, onRetry: () => {} }),
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('vpn.example.pl');
    expect(html).toContain('Spróbuj ponownie');
  });
});
