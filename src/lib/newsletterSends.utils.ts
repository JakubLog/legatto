import { NEWSLETTER_CRITICAL_DAYS, NEWSLETTER_WARNING_DAYS } from '@/lib/moduleOwners';
import type { PulseLevel } from '@/integrations/supabase/types';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Wysyłka z historii dostawcy (`list_newsletters` newsletter-proxy, kształt znormalizowany). */
export interface HistorySendLike {
  id: string;
  /** Tylko dla faktycznie wysłanych (adapter dostawcy rozstrzyga, co jest wysłane). */
  sent_at: string | null;
  /** Wysyłka testowa ([TEST]) - nie liczy się do reguły. */
  is_test: boolean;
}

/** Wydanie wysłane z aplikacji (`newsletter_issues`, status 'sent'). */
export interface SentIssueLike {
  provider: string | null;
  provider_newsletter_id: string | null;
  sent_at: string | null;
}

export interface NewsletterSends {
  level: PulseLevel;
  reason: string | null;
  sentLast14Days: number;
}

/**
 * Ocena reguły "wysyłka co tydzień" z obu źródeł: historii aktywnego dostawcy (także wysyłki
 * zrobione bezpośrednio w jego panelu) i wydań wysłanych z aplikacji (wszyscy dostawcy).
 * Ta sama wysyłka w obu źródłach (`${provider}:${id}`) liczona raz. `null` = żadne źródło
 * niedostępne.
 */
export function evaluateNewsletterSends(
  history: { provider: string; newsletters: HistorySendLike[] } | undefined,
  issues: SentIssueLike[] | undefined,
  now: number,
): NewsletterSends | null {
  if (!history && !issues) return null;

  const sends = new Map<string, number>();
  for (const n of history?.newsletters ?? []) {
    if (n.is_test || !n.sent_at) continue;
    const time = new Date(n.sent_at).getTime();
    if (!Number.isNaN(time) && time <= now) sends.set(`${history?.provider}:${n.id}`, time);
  }
  for (const issue of issues ?? []) {
    const time = issue.sent_at ? new Date(issue.sent_at).getTime() : Number.NaN;
    if (Number.isNaN(time)) continue;
    const key =
      issue.provider && issue.provider_newsletter_id
        ? `${issue.provider}:${issue.provider_newsletter_id}`
        : `issue:${issue.sent_at}`;
    // Wysyłka u dostawcy może nie mieć jeszcze sent_at tuż po utworzeniu - wtedy bierzemy wydanie.
    if (!sends.has(key)) sends.set(key, time);
  }

  const times = [...sends.values()];
  const days = times.length > 0 ? Math.floor((now - Math.max(...times)) / DAY_MS) : null;
  const level: PulseLevel =
    days === null || days > NEWSLETTER_CRITICAL_DAYS
      ? 'critical'
      : days > NEWSLETTER_WARNING_DAYS
        ? 'warning'
        : 'ok';
  return {
    level,
    reason:
      level === 'ok'
        ? null
        : days === null
          ? 'Brak wysłanych newsletterów'
          : `Ostatnia wysyłka ${days} dni temu (cel: co tydzień)`,
    sentLast14Days: times.filter((t) => now - t <= 14 * DAY_MS).length,
  };
}
