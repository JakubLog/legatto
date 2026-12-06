import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeGrNewsletter } from './getresponse';
import { createResendAdapter, normalizeResendBroadcast } from './resend';
import { applyMergeTags, hasUnsubscribeToken, TEST_MERGE_TAGS } from './tokens';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const SEGMENT = '78261eea-8f8b-4381-83c6-79fa7120f1cf';

describe('normalizeGrNewsletter', () => {
  it('sendMetrics finished = wysłany z sent_at = sendOn', () => {
    const n = normalizeGrNewsletter(
      { newsletterId: 'abc1', name: 'Wydanie', subject: 'Temat', status: 'enabled', sendOn: '2026-12-01T10:00:00+0000', sendMetrics: { status: 'finished' } },
      NOW,
    );
    expect(n).toMatchObject({ id: 'abc1', status: 'sent', sent_at: '2026-12-01T10:00:00.000Z', is_test: false });
  });

  it('wysyłka w toku liczy się jako wysłana, zaplanowana nie', () => {
    const sending = normalizeGrNewsletter({ newsletterId: 'a', sendOn: '2026-12-06T11:00:00Z', sendMetrics: { status: 'in_progress' } }, NOW);
    const scheduled = normalizeGrNewsletter({ newsletterId: 'b', sendOn: '2026-12-07T11:00:00Z', sendMetrics: { status: 'scheduled' } }, NOW);
    expect(sending).toMatchObject({ status: 'sending', sent_at: '2026-12-06T11:00:00.000Z' });
    expect(scheduled).toMatchObject({ status: 'scheduled', sent_at: null });
  });

  it('bez sendMetrics: sendOn w przeszłości = wysłany, w przyszłości = zaplanowany', () => {
    expect(normalizeGrNewsletter({ newsletterId: 'a', sendOn: '2026-12-05T00:00:00Z' }, NOW)).toMatchObject({ status: 'sent' });
    expect(normalizeGrNewsletter({ newsletterId: 'b', sendOn: '2026-12-08T00:00:00Z' }, NOW)).toMatchObject({ status: 'scheduled', sent_at: null });
  });

  it('szkic i anulowany nie mają sent_at mimo sendOn w przeszłości', () => {
    expect(normalizeGrNewsletter({ newsletterId: 'a', status: 'draft', sendOn: '2026-12-01T00:00:00Z' }, NOW)).toMatchObject({ status: 'draft', sent_at: null });
    expect(normalizeGrNewsletter({ newsletterId: 'b', status: 'canceled', sendOn: '2026-12-01T00:00:00Z', sendMetrics: { status: 'finished' } }, NOW))
      .toMatchObject({ status: 'unknown', sent_at: null });
  });

  it('prefiks [TEST] w temacie albo nazwie = is_test; element bez id pomijany', () => {
    expect(normalizeGrNewsletter({ newsletterId: 'a', subject: '[TEST] Temat' }, NOW)?.is_test).toBe(true);
    expect(normalizeGrNewsletter({ newsletterId: 'b', name: '[TEST] Nazwa' }, NOW)?.is_test).toBe(true);
    expect(normalizeGrNewsletter({ name: 'x' }, NOW)).toBeNull();
  });
});

describe('normalizeResendBroadcast', () => {
  it('daty Resend ("YYYY-MM-DD HH:MM:SS.sss+00") jako ISO, subject = nazwa', () => {
    const n = normalizeResendBroadcast({
      id: 'b1',
      name: 'Newsletter 49',
      status: 'sent',
      created_at: '2026-12-01 19:32:22.980+00',
      scheduled_at: null,
      sent_at: '2026-12-02 19:32:22.980+00',
    });
    expect(n).toEqual({
      id: 'b1',
      name: 'Newsletter 49',
      subject: 'Newsletter 49',
      created_at: '2026-12-01T19:32:22.980Z',
      sent_at: '2026-12-02T19:32:22.980Z',
      status: 'sent',
      is_test: false,
    });
  });

  it('queued = w toku (sent_at z daty wysyłki albo utworzenia); draft/canceled bez sent_at', () => {
    expect(normalizeResendBroadcast({ id: 'q', status: 'queued', created_at: '2026-12-06 10:00:00+00', sent_at: null }))
      .toMatchObject({ status: 'sending', sent_at: '2026-12-06T10:00:00.000Z' });
    expect(normalizeResendBroadcast({ id: 'd', status: 'draft', created_at: '2026-12-06 10:00:00+00' })).toMatchObject({ status: 'draft', sent_at: null });
    expect(normalizeResendBroadcast({ id: 'c', status: 'canceled', sent_at: '2026-12-06 10:00:00+00' })).toMatchObject({ status: 'unknown', sent_at: null });
  });
});

describe('tokeny treści', () => {
  const html = '<p>Cześć, {{LEGATTO_FIRST_NAME}}!</p><a href="{{LEGATTO_UNSUBSCRIBE_URL}}">Wypisz</a>';

  it('podmiana na tagi dostawcy i wartości testowe', () => {
    expect(applyMergeTags(html, { firstName: '[[firstname]]', unsubscribeUrl: '[[remove]]' }))
      .toBe('<p>Cześć, [[firstname]]!</p><a href="[[remove]]">Wypisz</a>');
    expect(applyMergeTags(html, TEST_MERGE_TAGS)).toBe('<p>Cześć, !</p><a href="#">Wypisz</a>');
  });

  it('brak tokenu wypisu (np. stary [[remove]]) blokuje prawdziwą wysyłkę', () => {
    expect(hasUnsubscribeToken(html)).toBe(true);
    expect(hasUnsubscribeToken('<a href="[[remove]]">Wypisz</a>')).toBe(false);
  });
});

describe('adapter Resend (bez sieci)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubFetch(responses: Array<{ status: number; body: unknown }>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const next = responses.shift() ?? { status: 200, body: {} };
      return new Response(JSON.stringify(next.body), { status: next.status });
    }));
    return calls;
  }

  const adapter = () =>
    createResendAdapter('re_test', {
      segment_id: SEGMENT,
      from_email: 'biuro@posel.pl',
      from_name: 'Biuro Posła J. Kowalskiego',
      reply_to_email: 'kontakt@posel.pl',
    });

  it('wysyłka: broadcast z send=true, From w cudzysłowie (kropka w nazwie), tagi Resend', async () => {
    const calls = stubFetch([{ status: 200, body: { id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' } }]);
    const a = adapter();
    const target = a.resolveTarget('', undefined, false);
    if (typeof target === 'string') throw new Error(target);
    const r = await a.send(target, {
      name: 'Wydanie 49',
      subject: 'Temat',
      html: applyMergeTags('<a href="{{LEGATTO_UNSUBSCRIBE_URL}}">x</a> {{LEGATTO_FIRST_NAME}}', a.mergeTags),
      plain: 'x',
    });
    expect(r).toEqual({ ok: true, value: { newsletterId: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' } });
    expect(calls[0].url).toBe('https://api.resend.com/broadcasts');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({
      segment_id: SEGMENT,
      from: '"Biuro Posła J. Kowalskiego" <biuro@posel.pl>',
      reply_to: 'kontakt@posel.pl',
      name: 'Wydanie 49',
      send: true,
      html: '<a href="{{{RESEND_UNSUBSCRIBE_URL}}}">x</a> {{{contact.first_name}}}',
    });
    expect((calls[0].init.headers as Record<string, string>)['User-Agent']).toBeTruthy();
  });

  it('test: POST /emails z [TEST], bez tokenów i z Idempotency-Key', async () => {
    const calls = stubFetch([{ status: 200, body: { id: 'e1' } }]);
    const a = adapter();
    const target = a.resolveTarget(undefined, undefined, true);
    if (typeof target === 'string') throw new Error(target);
    expect(target.listId).toBeNull();
    await a.sendTest(target, { name: 'n', subject: 'Temat', html: 'Hej {{LEGATTO_FIRST_NAME}} <a href="{{LEGATTO_UNSUBSCRIBE_URL}}">', plain: 'p' }, 'ja@posel.pl');
    expect(calls[0].url).toBe('https://api.resend.com/emails');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({ to: ['ja@posel.pl'], subject: '[TEST] Temat', html: 'Hej  <a href="#">' });
    expect((calls[0].init.headers as Record<string, string>)['Idempotency-Key']).toMatch(/^newsletter-test\/[0-9a-f]{64}$/);
  });

  it('klucz tylko do wysyłki: czytelny komunikat o Full access', async () => {
    stubFetch([{ status: 401, body: { statusCode: 401, name: 'restricted_api_key', message: 'This API key is restricted to only send emails.' } }]);
    const r = await adapter().listLists();
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('restricted_api_key');
      expect(r.message).toContain('Full access');
    }
  });

  it('usunięcie wysłanego broadcastu: 409 z wyjaśnieniem', async () => {
    stubFetch([{ status: 422, body: { statusCode: 422, name: 'validation_error', message: 'Broadcast already sent' } }]);
    const r = await adapter().deleteNewsletter('49a3999c-0ce1-4ea6-ab68-afcd6dc2e794');
    expect(r).toMatchObject({ ok: false, httpStatus: 409 });
  });

  it('sync istniejącego kontaktu nie nadpisuje unsubscribed i dodaje do segmentu', async () => {
    const calls = stubFetch([
      { status: 200, body: { id: 'c1', email: 'jan@x.pl', unsubscribed: true } },
      { status: 200, body: { id: 'c1' } },
      { status: 200, body: { id: SEGMENT } },
    ]);
    const r = await adapter().syncContact({ email: 'jan@x.pl', firstName: 'Jan', lastName: '', storedProviderId: null }, SEGMENT);
    expect(r.ok).toBe(true);
    expect(calls.map((c) => `${c.init.method ?? 'GET'} ${c.url}`)).toEqual([
      'GET https://api.resend.com/contacts/jan%40x.pl',
      'PATCH https://api.resend.com/contacts/jan%40x.pl',
      `POST https://api.resend.com/contacts/jan%40x.pl/segments/${SEGMENT}`,
    ]);
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ first_name: 'Jan' });
  });

  it('sync nowego kontaktu: utworzenie z unsubscribed=false w segmencie', async () => {
    const calls = stubFetch([{ status: 404, body: { name: 'not_found' } }, { status: 200, body: { id: 'c2' } }]);
    await adapter().syncContact({ email: 'ala@x.pl', firstName: 'Ala', lastName: 'Nowak', storedProviderId: null }, SEGMENT);
    expect(JSON.parse(String(calls[1].init.body))).toEqual({
      email: 'ala@x.pl',
      first_name: 'Ala',
      last_name: 'Nowak',
      unsubscribed: false,
      segments: [{ id: SEGMENT }],
    });
  });
});
