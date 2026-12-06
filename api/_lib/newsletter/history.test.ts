import { describe, expect, it } from 'vitest';
import { grSends, resendSends } from './history.js';

const NOW = Date.parse('2026-12-06T12:00:00Z');

describe('grSends', () => {
  it('wysłane i w toku; bez szkiców, testów, zaplanowanych i anulowanych', () => {
    const sends = grSends(
      [
        { newsletterId: 'a', subject: 'Temat', sendOn: '2026-12-01T10:00:00+0000', sendMetrics: { status: 'finished' } },
        { newsletterId: 'b', subject: 'Temat', sendOn: '2026-12-06T11:00:00Z', sendMetrics: { status: 'in_progress' } },
        { newsletterId: 'c', subject: 'Temat', sendOn: '2026-12-05T00:00:00Z' },
        { newsletterId: 'd', subject: '[TEST] Temat', sendOn: '2026-12-05T00:00:00Z' },
        { newsletterId: 'e', status: 'draft', sendOn: '2026-12-05T00:00:00Z' },
        { newsletterId: 'f', sendOn: '2026-12-08T00:00:00Z' },
        { newsletterId: 'g', sendOn: '2026-12-05T00:00:00Z', sendMetrics: { status: 'scheduled' } },
        { newsletterId: 'h', status: 'canceled', sendOn: '2026-12-05T00:00:00Z' },
      ],
      NOW,
    );
    expect(sends).toEqual([
      { id: 'a', sent_at: '2026-12-01T10:00:00.000Z' },
      { id: 'b', sent_at: '2026-12-06T11:00:00.000Z' },
      { id: 'c', sent_at: '2026-12-05T00:00:00.000Z' },
    ]);
  });

  it('odpowiedź inna niż tablica = historia niedostępna', () => {
    expect(grSends({ message: 'x' }, NOW)).toBeNull();
  });
});

describe('resendSends', () => {
  it('sent i queued z datami Resend jako ISO; szkice, anulowane i [TEST] pominięte', () => {
    const sends = resendSends({
      object: 'list',
      data: [
        { id: '1', name: 'Wydanie', status: 'sent', created_at: '2026-12-01 19:32:22.980+00', sent_at: '2026-12-02 19:32:22.980+00' },
        { id: '2', name: 'Wydanie', status: 'queued', created_at: '2026-12-06 10:00:00+00', scheduled_at: null, sent_at: null },
        { id: '3', name: 'Szkic', status: 'draft', created_at: '2026-12-06 10:00:00+00' },
        { id: '4', name: 'Przerwany', status: 'canceled', sent_at: '2026-12-06 10:00:00+00' },
        { id: '5', name: '[TEST] Wydanie', status: 'sent', sent_at: '2026-12-06 10:00:00+00' },
      ],
    });
    expect(sends).toEqual([
      { id: '1', sent_at: '2026-12-02T19:32:22.980Z' },
      { id: '2', sent_at: '2026-12-06T10:00:00.000Z' },
    ]);
  });

  it('odpowiedź bez data = historia niedostępna', () => {
    expect(resendSends({ name: 'validation_error' })).toBeNull();
  });
});
