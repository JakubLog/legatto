import { describe, expect, it } from 'vitest';

import { NEWSLETTER_CRITICAL_DAYS, NEWSLETTER_WARNING_DAYS } from '@/lib/moduleOwners';
import { evaluateNewsletterSends, type HistorySendLike, type SentIssueLike } from './newsletterSends.utils';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-06T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW - days * DAY_MS).toISOString();

const send = (id: string, sentAt: string | null, isTest = false): HistorySendLike => ({
  id,
  sent_at: sentAt,
  is_test: isTest,
});

const issue = (provider: string | null, id: string | null, sentAt: string | null): SentIssueLike => ({
  provider,
  provider_newsletter_id: id,
  sent_at: sentAt,
});

describe('evaluateNewsletterSends', () => {
  it('bez żadnego źródła zwraca null', () => {
    expect(evaluateNewsletterSends(undefined, undefined, NOW)).toBeNull();
  });

  it('brak wysyłek = krytycznie', () => {
    const r = evaluateNewsletterSends({ provider: 'resend', newsletters: [] }, [], NOW);
    expect(r).toEqual({ level: 'critical', reason: 'Brak wysłanych newsletterów', sentLast14Days: 0 });
  });

  it('liczy historię dostawcy, pomija testy i niewysłane', () => {
    const r = evaluateNewsletterSends(
      {
        provider: 'getresponse',
        newsletters: [send('a', daysAgo(2)), send('t', daysAgo(1), true), send('d', null)],
      },
      undefined,
      NOW,
    );
    expect(r).toMatchObject({ level: 'ok', reason: null, sentLast14Days: 1 });
  });

  it('ta sama wysyłka w historii i w wydaniach liczona raz (klucz provider:id)', () => {
    const r = evaluateNewsletterSends(
      { provider: 'resend', newsletters: [send('b-1', daysAgo(3))] },
      [issue('resend', 'b-1', daysAgo(3)), issue('getresponse', 'b-1', daysAgo(5))],
      NOW,
    );
    // Wydanie GetResponse o tym samym id u innego dostawcy to inna wysyłka.
    expect(r?.sentLast14Days).toBe(2);
  });

  it('wydania z obu dostawców liczą się bez historii (np. dostawca nieaktywny)', () => {
    const r = evaluateNewsletterSends(
      undefined,
      [issue('getresponse', 'g-1', daysAgo(20)), issue('resend', 'r-1', daysAgo(NEWSLETTER_WARNING_DAYS + 1))],
      NOW,
    );
    expect(r?.level).toBe('warning');
    expect(r?.sentLast14Days).toBe(1);
  });

  it('wydanie bez id dostawcy liczy się po dacie wysyłki', () => {
    const r = evaluateNewsletterSends(undefined, [issue(null, null, daysAgo(1)), issue(null, null, daysAgo(2))], NOW);
    expect(r?.sentLast14Days).toBe(2);
  });

  it('ostatnia wysyłka dawno = krytycznie z powodem', () => {
    const days = NEWSLETTER_CRITICAL_DAYS + 3;
    const r = evaluateNewsletterSends({ provider: 'resend', newsletters: [send('x', daysAgo(days))] }, [], NOW);
    expect(r).toEqual({
      level: 'critical',
      reason: `Ostatnia wysyłka ${days} dni temu (cel: co tydzień)`,
      sentLast14Days: 0,
    });
  });
});
