import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mpForms } from '../siteIdentity.js';
import { renderNotification, type RenderContext } from './templates.js';

// Web push jest szyfrowany ECDH P-256 + AES-128-GCM (RFC 8291) i uwierzytelniany VAPID ES256 (RFC 8292) -
// algorytmy narzuca protokół, bez wariantu postkwantowego. Dlatego push nie może nieść danych: każda
// treść z bazy (tytuły, komentarze, uwagi, nazwiska, miejsca) trafia tylko do e-maila. Ten test pilnuje,
// że wartownik z dowolnego pola payloadu nie pojawia się w wiadomości push dla żadnego rodzaju.

const S = 'WARTOWNIK';
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const sentinelPayloads: Record<string, unknown[]> = {
  security_integration: [{ service: 'mcp', name: `${S}-nazwa`, at: '2026-12-06T10:00:00Z' }, { service: `${S}-usluga`, name: S }],
  security_account: [
    { event: 'sessions_revoked', actor: `${S}-aktor` },
    { event: 'mfa_reset', actor: `${S}-aktor` },
    { event: 'permissions_changed', actor: `${S}-aktor`, changes: { role: { from: S, to: S }, scope_cases: { from: S, to: S } } },
  ],
  case_assigned: [{ case_id: ID, title: `${S}-tytul`, due_date: '2026-12-24', actor: `${S}-aktor` }],
  case_deadline: [{ case_id: ID, title: `${S}-tytul`, due_date: '2026-12-24' }],
  public_submission: [{ case_id: ID, title: `${S}-zgloszenie`, count: 1 }, { title: `${S}-zgloszenie`, count: 3 }],
  case_mention: [{ case_id: ID, case_title: `${S}-tytul`, actor_name: `${S}-aktor`, excerpt: `${S}-komentarz`, comment_id: ID }],
  case_comment: [{ case_id: ID, case_title: `${S}-tytul`, actor_name: `${S}-aktor`, excerpt: `${S}-komentarz`, comment_id: ID }],
  event_assigned: [{ event_id: ID, title: `${S}-wydarzenie`, starts_at: '2026-12-24T10:00:00Z', actor: `${S}-aktor` }],
  interpellation_review: [
    { interpellation_id: ID, subject: `${S}-temat`, status: 'oczekuje', actor: `${S}-aktor` },
    { interpellation_id: ID, subject: `${S}-temat`, status: 'po_poprawkach', revision: 2, actor: `${S}-aktor` },
  ],
  interpellation_decision: ['zaakceptowana', 'uwagi', 'odrzucona', S].map((status) => ({
    interpellation_id: ID,
    subject: `${S}-temat`,
    status,
    actor: `${S}-aktor`,
    review_notes: `${S}-uwagi`,
  })),
  signing_request: [
    { count: 1, titles: [`${S}-dokument`], actor_name: `${S}-aktor`, document_id: ID, note: `${S}-notatka` },
    { count: 3, titles: [`${S}-a`, `${S}-b`, `${S}-c`], actor_name: `${S}-aktor`, revised: true, note: `${S}-notatka` },
  ],
  signing_decision: ['do_poprawy', 'podpisany', 'wyslany', S].flatMap((decision) => [
    { decision, count: 1, titles: [`${S}-dokument`], actor_name: `${S}-aktor`, document_id: ID, notes: `${S}-uwagi` },
    { decision, count: 2, titles: [`${S}-a`, `${S}-b`], actor_name: `${S}-aktor`, notes: `${S}-uwagi` },
  ]),
  // `module` to kod obszaru z CHECK module_owners_module_check (nie treść) - tytuł push używa jego etykiety.
  responsibility: ['kalendarz', 'teren', 'interpelacje', 'budzet', 'newsletter'].map((module) => ({ module, actor: `${S}-aktor` })),
  weekly_digest: [digest('week')],
  daily_digest: [digest('day')],
  test: [{ channel: 'push' }, { channel: 'email' }],
};

function digest(period: 'day' | 'week') {
  const kase = { id: ID, title: `${S}-sprawa`, due_date: '2026-12-24', days_overdue: 2 };
  return {
    period,
    today: '2026-12-06',
    horizon: '2026-12-13',
    overdue_count: 1,
    overdue_cases: [kase],
    due_count: 1,
    due_cases: [kase],
    events_count: 1,
    events: [{ id: ID, title: `${S}-wydarzenie`, starts_at: '2026-12-07T10:00:00Z', all_day: false, location: `${S}-miejsce` }],
    office: { overdue_count: 1, unassigned_count: 1, public_new_count: 1, interpellations_pending: 1 },
    interpellations: { remarks: 1, send_overdue: 1 },
    budget: { month: '2026-12', spent: 100, limit: 50, missing_invoices: 1 },
  };
}

function ctx(includeTitles: boolean): RenderContext {
  return { officeName: `Biuro ${S}`, appUrl: 'https://biuro.example', includeTitles, mp: mpForms('m') };
}

describe('powiadomienia push bez danych (RFC 8291/8292: P-256, bez wariantu PQ)', () => {
  const cases = Object.entries(sentinelPayloads).flatMap(([kind, payloads]) =>
    payloads.flatMap((payload, i) => [true, false].map((includeTitles) => ({ kind, i, payload, includeTitles }))),
  );

  it.each(cases)('$kind #$i (include_titles=$includeTitles): push bez treści z payloadu', ({ kind, payload, includeTitles }) => {
    const { push } = renderNotification(kind, payload, ctx(includeTitles));
    expect(JSON.stringify(push)).not.toContain(S);
    // Link tylko do ścieżki w portalu (identyfikatory, bez parametrów z treścią).
    expect(push.url).toMatch(/^\/[A-Za-z0-9/_#?=%.-]*$/);
    expect(push.tag).toBe(kind);
  });

  it('wartowniki docierają do e-maila przy include_titles (test nie jest pusty)', () => {
    for (const kind of ['case_assigned', 'case_comment', 'interpellation_decision', 'signing_request', 'weekly_digest']) {
      const rendered = renderNotification(kind, sentinelPayloads[kind][0], ctx(true));
      expect(rendered.text).toContain(S);
    }
  });

  it('obejmuje każdy rodzaj z buildMessage (nowy rodzaj = nowy payload z wartownikami)', () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, 'templates.ts'), 'utf8');
    const switchBody = source.slice(source.indexOf('function buildMessage('), source.indexOf('// Render'));
    const kinds = [...switchBody.matchAll(/case '([a-z_]+)':/g)].map((m) => m[1]);
    expect(kinds.length).toBeGreaterThan(10);
    expect(Object.keys(sentinelPayloads).sort()).toEqual(kinds.sort());
  });
});
