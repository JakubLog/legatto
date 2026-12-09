import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { AdminModeBanner } from './AdminModeBanner';
import type { RuntimeConfig } from '@/lib/runtime-config';

type BannerConfig = Pick<RuntimeConfig, 'surface' | 'crmOrigin'>;

function render(config: BannerConfig, path = '/biuro/sprawy?status=nowe') {
  return renderToStaticMarkup(
    createElement(StaticRouter, { location: path }, createElement(AdminModeBanner, { config })),
  );
}

describe('AdminModeBanner', () => {
  it('na powierzchni admin pokazuje region z linkiem do tej samej ścieżki w CRM', () => {
    const html = render({ surface: 'admin', crmOrigin: 'https://app.example.pl' });
    expect(html).toContain('<section aria-label=');
    expect(html).toContain('href="https://app.example.pl/biuro/sprawy?status=nowe"');
  });

  it('bez originu CRM zostaje sam baner, bez linku', () => {
    const html = render({ surface: 'admin', crmOrigin: null });
    expect(html).toContain('<section');
    expect(html).not.toContain('href=');
  });

  it('na CRM i na Vercelu nic nie renderuje', () => {
    expect(render({ surface: 'crm', crmOrigin: 'https://app.example.pl' })).toBe('');
    expect(render({ surface: null, crmOrigin: null })).toBe('');
  });
});
