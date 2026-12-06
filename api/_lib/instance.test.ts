import { describe, expect, it, vi } from 'vitest';
import {
  allowedAiProviders,
  allowedNewsletterProviders,
  icsAllowedHosts,
  instanceFlags,
  isIcsHostAllowed,
  operatorAi,
} from './instance';

vi.spyOn(console, 'error').mockImplementation(() => {});

describe('flagi instancji', () => {
  it('Vercel: AI/MCP/e-mail fail-closed, push/newsletter/ICS jak dotąd', () => {
    expect(instanceFlags({})).toEqual({ ai: false, mcp: false, email: false, push: true, newsletter: true, ics: true });
  });

  it('VPS: wszystko opt-in', () => {
    expect(instanceFlags({ LEGATTO_TARGET: 'selfhost' })).toEqual({
      ai: false,
      mcp: false,
      email: false,
      push: false,
      newsletter: false,
      ics: false,
    });
  });

  it('MCP niezależny od AI', () => {
    expect(instanceFlags({ INSTANCE_AI: 'off', INSTANCE_MCP: 'on' })).toMatchObject({ ai: false, mcp: true });
    expect(instanceFlags({ INSTANCE_AI: 'on' })).toMatchObject({ ai: true, mcp: false });
  });

  it('niepoprawna wartość = off', () => {
    expect(instanceFlags({ INSTANCE_PUSH: 'yes' }).push).toBe(false);
    expect(instanceFlags({ INSTANCE_ICS: ' ON ' }).ics).toBe(true);
  });
});

describe('ICS_ALLOWED_HOSTS', () => {
  it('Vercel bez zmiennej = bez listy; VPS bez zmiennej = pusta lista', () => {
    expect(icsAllowedHosts({})).toBeNull();
    expect(icsAllowedHosts({ LEGATTO_TARGET: 'selfhost' })).toEqual([]);
  });

  it('dokładne nazwy hostów, bez wildcardów i adresów IP', () => {
    const env = { ICS_ALLOWED_HOSTS: 'Calendar.Google.com, *.example.com, 10.0.0.1, outlook.office365.com,' };
    expect(icsAllowedHosts(env)).toEqual(['calendar.google.com', 'outlook.office365.com']);
    expect(isIcsHostAllowed('https://calendar.google.com/calendar/ical/x/basic.ics', env)).toBe(true);
    expect(isIcsHostAllowed('https://evil.calendar.google.com.attacker.pl/x.ics', env)).toBe(false);
    expect(isIcsHostAllowed('nie-url', env)).toBe(false);
  });
});

describe('dostawcy integracji', () => {
  it('Vercel bez zmiennej = cały katalog; VPS bez zmiennej = żaden', () => {
    expect(allowedAiProviders({})).toEqual(['anthropic', 'mistral']);
    expect(allowedNewsletterProviders({})).toEqual(['getresponse', 'resend']);
    expect(allowedAiProviders({ LEGATTO_TARGET: 'selfhost' })).toEqual([]);
    expect(allowedNewsletterProviders({ LEGATTO_TARGET: 'selfhost' })).toEqual([]);
  });

  it('lista operatora: nieznane nazwy pominięte, bez duplikatów', () => {
    expect(allowedAiProviders({ AI_PROVIDERS: ' Mistral, openai,mistral' })).toEqual(['mistral']);
    expect(allowedNewsletterProviders({ LEGATTO_TARGET: 'selfhost', NEWSLETTER_PROVIDERS: 'resend' })).toEqual(['resend']);
  });

  it('klucz operatora bez AI_PROVIDER = anthropic; AI_PROVIDER bez klucza nic nie zmienia', () => {
    expect(operatorAi({ AI_API_KEY: 'k' })).toMatchObject({ provider: 'anthropic', misconfigured: false });
    expect(operatorAi({ AI_PROVIDER: 'nieznany' })).toMatchObject({ provider: null, apiKey: null, misconfigured: false });
    expect(operatorAi({ AI_MODEL: 'm' })).toMatchObject({ provider: null, model: 'm', modelProvider: 'anthropic' });
    expect(operatorAi({ AI_MODEL: 'm', AI_PROVIDER: 'mistral' })).toMatchObject({ provider: null, modelProvider: 'mistral' });
  });

  it('klucz operatora u nieznanego albo niedozwolonego dostawcy = błędna konfiguracja', () => {
    expect(operatorAi({ AI_API_KEY: 'k', AI_PROVIDER: 'openai' }).misconfigured).toBe(true);
    expect(operatorAi({ AI_API_KEY: 'k', AI_PROVIDER: 'mistral', AI_PROVIDERS: 'anthropic' }).misconfigured).toBe(true);
    expect(operatorAi({ AI_API_KEY: 'k', AI_PROVIDER: 'mistral' })).toMatchObject({ provider: 'mistral', misconfigured: false });
  });
});
