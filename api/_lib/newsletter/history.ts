import { getServiceClient } from '../supabase.js';
import { allowedNewsletterProviders, instanceFlags } from '../instance.js';
import {
  DEFAULT_NEWSLETTER_PROVIDER,
  NEWSLETTER_PROVIDER_SECRET,
  NEWSLETTER_PROVIDER_SETTING,
  isNewsletterProvider,
  type NewsletterProviderId,
} from '../../../src/lib/integration-providers.js';

// Historia wysylek newslettera u aktywnego dostawcy (app_settings.newsletter_provider) dla serwera
// (sygnal newslettera w briefingu MCP/PoliAI). Maly klient tylko do odczytu historii; pelna obsluga
// dostawcow (wysylka, kontakty, normalizacja dla SPA) jest w Edge Function newsletter-proxy
// (adaptery getresponse.ts / resend.ts) - regula "wyslany" musi zgadzac sie z ich normalizacja.
// Klucz API z Vault przez service_get_secrets, jak newsletter-proxy.

const TIMEOUT_MS = 5_000;
const HISTORY_SIZE = 20;
const TEST_PREFIX = '[TEST]';
const GR_NEWSLETTERS_URL = 'https://api.getresponse.com/v3/newsletters';
const RESEND_BROADCASTS_URL = 'https://api.resend.com/broadcasts';

/** Faktycznie wyslany newsletter (bez wysylek testowych). */
export interface NewsletterSend {
  id: string;
  sent_at: string;
}

export interface NewsletterSendHistory {
  provider: NewsletterProviderId;
  sends: NewsletterSend[];
}

function isoTime(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  // Resend: "2026-12-02 19:32:22.980+00" (bez "T" i minut strefy).
  const time = new Date(value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')).getTime();
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

const GR_FAILED_STATUSES: Record<string, true> = { draft: true, failed: true, error: true, canceled: true, cancelled: true };

/**
 * GET /newsletters GetResponse v3 -> wyslane. GR nie zwraca statusu 'sent': postep wysylki jest
 * w sendMetrics.status ('scheduled' | 'in_progress' | 'finished'); bez sendMetrics wyslany =
 * sendOn w przeszlosci. Wysylka w toku liczy sie jako wyslana (jak normalizeGrNewsletter w proxy).
 */
export function grSends(body: unknown, now: number): NewsletterSend[] | null {
  if (!Array.isArray(body)) return null;
  const sends: NewsletterSend[] = [];
  for (const item of body as Array<Record<string, unknown> | null>) {
    if (typeof item !== 'object' || item === null || typeof item.newsletterId !== 'string') continue;
    if ([item.name, item.subject].some((v) => typeof v === 'string' && v.startsWith(TEST_PREFIX))) continue;
    if (typeof item.status === 'string' && GR_FAILED_STATUSES[item.status.toLowerCase()]) continue;
    const sentAt = isoTime(item.sendOn);
    if (!sentAt) continue;
    const metrics = (item.sendMetrics as { status?: unknown } | null | undefined)?.status;
    const sent =
      typeof metrics === 'string' && metrics
        ? metrics.toLowerCase() === 'finished' || metrics.toLowerCase() === 'in_progress'
        : Date.parse(sentAt) <= now;
    if (sent) sends.push({ id: item.newsletterId, sent_at: sentAt });
  }
  return sends;
}

/**
 * GET /broadcasts Resend -> wyslane: 'sent' i 'queued' (wysylka w toku), jak normalizeResendBroadcast
 * w proxy; 'canceled' i szkice pomijane.
 */
export function resendSends(body: unknown): NewsletterSend[] | null {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  const sends: NewsletterSend[] = [];
  for (const item of data as Array<Record<string, unknown> | null>) {
    if (typeof item !== 'object' || item === null || typeof item.id !== 'string') continue;
    if ([item.name, item.subject].some((v) => typeof v === 'string' && v.startsWith(TEST_PREFIX))) continue;
    if (item.status !== 'sent' && item.status !== 'queued') continue;
    const sentAt = isoTime(item.sent_at) ?? isoTime(item.scheduled_at) ?? isoTime(item.created_at);
    if (sentAt) sends.push({ id: item.id, sent_at: sentAt });
  }
  return sends;
}

async function fetchJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  return res.ok ? res.json() : null;
}

/**
 * Wyslane newslettery aktywnego dostawcy (najnowsze HISTORY_SIZE). null = historia niedostepna:
 * INSTANCE_NEWSLETTER=off, dostawca spoza NEWSLETTER_PROVIDERS, brak klucza, blad albo timeout.
 */
export async function fetchNewsletterSends(): Promise<NewsletterSendHistory | null> {
  if (!instanceFlags().newsletter) return null;
  try {
    const supabase = getServiceClient();
    const { data: setting, error: settingError } = await supabase
      .from('app_settings')
      .select('value')
      .eq('key', NEWSLETTER_PROVIDER_SETTING)
      .maybeSingle();
    if (settingError) return null;
    const rawProvider: unknown = setting?.value;
    const provider = isNewsletterProvider(rawProvider) ? rawProvider : DEFAULT_NEWSLETTER_PROVIDER;
    if (!allowedNewsletterProviders().includes(provider)) return null;

    const secretKey = NEWSLETTER_PROVIDER_SECRET[provider];
    const { data, error } = await supabase.rpc('service_get_secrets', { p_keys: [secretKey] });
    if (error) return null;
    const apiKey = ((data ?? []) as { key: string; value: string }[]).find((r) => r.key === secretKey)?.value.trim() ?? '';
    if (!apiKey) return null;

    let sends: NewsletterSend[] | null;
    if (provider === 'resend') {
      const body = await fetchJson(`${RESEND_BROADCASTS_URL}?limit=${HISTORY_SIZE}`, {
        Authorization: `Bearer ${apiKey}`,
        // Resend odrzuca zapytania bez User-Agent (403).
        'User-Agent': 'legatto-briefing/1',
      });
      sends = resendSends(body);
    } else {
      const params = new URLSearchParams({
        'sort[sendOn]': 'desc',
        perPage: String(HISTORY_SIZE),
        fields: 'newsletterId,name,subject,status,sendOn,sendMetrics',
      });
      sends = grSends(await fetchJson(`${GR_NEWSLETTERS_URL}?${params}`, { 'X-Auth-Token': `api-key ${apiKey}` }), Date.now());
    }
    return sends ? { provider, sends } : null;
  } catch {
    return null;
  }
}
