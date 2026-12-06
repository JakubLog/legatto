// Adapter Resend (https://api.resend.com): Broadcasts + Segments + globalne Contacts.
// Klucz newsletter_resend_api_key (osobny od resend_api_key powiadomien - broadcasty, segmenty
// i kontakty wymagaja klucza z uprawnieniem Full access), ustawienia newsletter_resend_* w app_settings.
//
// - listy = segmenty (GET /segments);
// - nadawca = "Nazwa <adres>" z ustawien; adres musi byc w zweryfikowanej domenie (GET /domains);
// - wysylka = POST /broadcasts z send: true (utworzenie i wysylka jednym wywolaniem - bez
//   osieroconego szkicu, gdy drugie wywolanie by sie nie udalo);
// - wysylka testowa = POST /emails do jednego adresu (bez kontaktu i segmentu);
// - kontakty sa globalne (adres e-mail = klucz), id kontaktu nie jest zapisywane w bazie.
//
// Resend wymaga naglowka User-Agent (bez niego 403, docs: api-reference/introduction).
// ID zasobow Resend to UUID (UUID_RE); adres kontaktu w sciezce przez encodeURIComponent.

import { UUID_RE } from '../_shared/auth.ts';
import {
  type HttpResult,
  type NewsletterAdapter,
  type NewsletterStatus,
  type NormalizedNewsletter,
  type ProviderFailure,
  EMAIL_RE,
  readBody,
  TEST_PREFIX,
  upstreamFailure,
} from './provider.ts';
import { applyMergeTags, TEST_MERGE_TAGS } from './tokens.ts';

const RESEND_BASE = 'https://api.resend.com';
const USER_AGENT = 'legatto-newsletter-proxy/1';
const CODE_RE = /^[a-z_]{1,64}$/;

export interface ResendSettings {
  segment_id: string;
  from_email: string;
  from_name: string;
  reply_to_email: string;
}

const STATUS_MAP: Record<string, NewsletterStatus> = {
  draft: 'draft',
  scheduled: 'scheduled',
  queued: 'sending',
  sent: 'sent',
};

/** Data z API Resend ("2026-12-02 19:32:22.980+00") jako ISO 8601; null = brak/niepoprawna. */
function toIso(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const iso = value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  const time = new Date(iso).getTime();
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/**
 * Broadcast z GET /broadcasts w ksztalcie znormalizowanym. Lista nie zwraca tematu - subject =
 * nazwa broadcastu (wysylka z aplikacji ustawia nazwe). 'queued' = wysylka w toku i liczy sie jako
 * wyslana (jak 'in_progress' w GetResponse); 'canceled' (przerwana) nie.
 */
export function normalizeResendBroadcast(item: unknown): NormalizedNewsletter | null {
  if (typeof item !== 'object' || item === null) return null;
  const b = item as {
    id?: unknown;
    name?: unknown;
    subject?: unknown;
    status?: unknown;
    created_at?: unknown;
    scheduled_at?: unknown;
    sent_at?: unknown;
  };
  if (typeof b.id !== 'string' || !b.id) return null;
  const name = typeof b.name === 'string' ? b.name : '';
  const subject = typeof b.subject === 'string' ? b.subject : name;
  const status = (typeof b.status === 'string' && STATUS_MAP[b.status]) || 'unknown';
  const createdAt = toIso(b.created_at);
  return {
    id: b.id,
    name,
    subject,
    created_at: createdAt,
    sent_at:
      status === 'sent' || status === 'sending' ? (toIso(b.sent_at) ?? toIso(b.scheduled_at) ?? createdAt) : null,
    status,
    is_test: subject.startsWith(TEST_PREFIX) || name.startsWith(TEST_PREFIX),
  };
}

/**
 * Naglowek From: "Nazwa <adres>". Nazwa z ustawien bez znakow lamiacych naglowek; w cudzyslowie,
 * gdy zawiera znaki spoza atext RFC 5322 (np. kropka, przecinek, nawias).
 */
function formatFrom(name: string, email: string): string {
  const clean = name.replace(/["<>\\\r\n]/g, '').trim();
  if (!clean) return email;
  return /^[\p{L}\p{N} !#$%&'*+\-/=?^_`{|}~]+$/u.test(clean) ? `${clean} <${email}>` : `"${clean}" <${email}>`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Blad Resend ({ statusCode, name, message }, docs: api-reference/errors) z czytelnym powodem.
 * Do logu trafia tylko `name`; `message` czytany wylacznie do rozpoznania przypadku.
 */
function resendFailure(r: HttpResult): ProviderFailure {
  const body = (typeof r.body === 'object' && r.body !== null ? r.body : {}) as { name?: unknown; message?: unknown };
  const code = typeof body.name === 'string' && CODE_RE.test(body.name) ? body.name : null;
  const text = typeof body.message === 'string' ? body.message.toLowerCase() : '';
  let message: string | null = null;
  if (code === 'restricted_api_key' && r.status === 401) {
    message = 'Klucz API Resend ma tylko uprawnienie wysyłki e-maili. Newsletter wymaga klucza z pełnym dostępem (Full access).';
  } else if (code === 'restricted_api_key' || code === 'suspended_api_key') {
    message = 'Klucz API Resend jest nieaktywny albo zawieszony.';
  } else if (r.status === 401 || text.includes('api key is invalid')) {
    message = 'Klucz API Resend jest nieprawidłowy albo został usunięty.';
  } else if (r.status === 403 && (text.includes('not verified') || text.includes('testing emails'))) {
    message = 'Adres nadawcy nie należy do zweryfikowanej domeny w Resend. Zweryfikuj domenę albo zmień adres w Integracje → Newsletter.';
  } else if (r.status === 403) {
    message = 'Klucz API Resend nie ma uprawnień do tej operacji (wymagany Full access).';
  } else if (r.status === 422) {
    message = 'Resend odrzucił dane (walidacja). Sprawdź nadawcę, segment i treść newslettera.';
  } else if (r.status === 429) {
    message = code?.endsWith('_quota_exceeded')
      ? 'Wyczerpano limit wysyłek w planie Resend.'
      : 'Przekroczono limit zapytań Resend. Spróbuj za chwilę.';
  }
  return upstreamFailure(r, code, message);
}

export function createResendAdapter(apiKey: string, settings: ResendSettings): NewsletterAdapter {
  async function resendRequest(path: string, init?: RequestInit & { idempotencyKey?: string }): Promise<HttpResult> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
    };
    if (init?.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey;
    const res = await fetch(`${RESEND_BASE}${path}`, { method: init?.method, body: init?.body, headers });
    return { ok: res.ok, status: res.status, body: await readBody(res) };
  }

  function listData(body: unknown): unknown[] {
    const data = (body as { data?: unknown } | null)?.data;
    return Array.isArray(data) ? data : [];
  }

  const fromEmail = settings.from_email.trim();
  const replyTo = settings.reply_to_email.trim();

  return {
    provider: 'resend',
    // docs: dashboard/broadcasts/editor ("Personalize your content", "Broadcast unsubscribe link").
    mergeTags: { firstName: '{{{contact.first_name}}}', unsubscribeUrl: '{{{RESEND_UNSUBSCRIBE_URL}}}' },
    storesContactId: false,
    summary: {
      has_default_list: Boolean(settings.segment_id),
      has_sender: Boolean(fromEmail),
      from_name: settings.from_name,
      from_email: fromEmail,
    },

    async checkStatus() {
      // Resend nie ma endpointu konta; GET /domains wymaga Full access, wiec sprawdza tez uprawnienia.
      const r = await resendRequest('/domains?limit=1');
      if (!r.ok) return resendFailure(r);
      return { ok: true, value: { name: null, email: null } };
    },

    async listLists() {
      const r = await resendRequest('/segments');
      if (!r.ok) return resendFailure(r);
      const lists = listData(r.body).flatMap((s) => {
        const seg = s as { id?: unknown; name?: unknown };
        return typeof seg.id === 'string' ? [{ id: seg.id, name: typeof seg.name === 'string' ? seg.name : seg.id }] : [];
      });
      return { ok: true, value: lists };
    },

    async listSenders() {
      const r = await resendRequest('/domains');
      if (!r.ok) return resendFailure(r);
      const domains = listData(r.body).flatMap((d) => {
        const dom = d as { name?: unknown; status?: unknown };
        return typeof dom.name === 'string' ? [{ name: dom.name, verified: dom.status === 'verified' }] : [];
      });
      return { ok: true, value: { senders: [], domains } };
    },

    async listNewsletters(page, perPage) {
      // Paginacja kursorem (after = id ostatniego elementu); strona N = N-ty kolejny odczyt.
      let after: string | null = null;
      for (let current = 1; ; current++) {
        const params = new URLSearchParams({ limit: String(perPage) });
        if (after) params.set('after', after);
        const r = await resendRequest(`/broadcasts?${params}`);
        if (!r.ok) return resendFailure(r);
        const items = listData(r.body);
        if (current === page) {
          const newsletters = items.flatMap((item) => {
            const n = normalizeResendBroadcast(item);
            return n ? [n] : [];
          });
          return { ok: true, value: newsletters };
        }
        const last = (items[items.length - 1] as { id?: unknown } | undefined)?.id;
        if ((r.body as { has_more?: unknown } | null)?.has_more !== true || typeof last !== 'string') {
          return { ok: true, value: [] };
        }
        after = last;
      }
    },

    resolveTarget(listIdRaw, _senderIdRaw, forTest) {
      // Resend nie ma obiektow nadawcy (senders = []): adres i nazwa zawsze z ustawien.
      if (fromEmail.length > 254 || !EMAIL_RE.test(fromEmail)) {
        return 'Brak lub nieprawidłowy adres nadawcy - skonfiguruj w Integracje → Newsletter';
      }
      if (replyTo && (replyTo.length > 254 || !EMAIL_RE.test(replyTo))) {
        return 'Nieprawidłowy adres do odpowiedzi (reply-to) - popraw w Integracje → Newsletter';
      }
      let listId: string | null = null;
      if (!forTest) {
        const candidate = listIdRaw == null || listIdRaw === '' ? settings.segment_id : listIdRaw;
        if (typeof candidate !== 'string' || !UUID_RE.test(candidate)) {
          return 'Brak lub nieprawidłowy segment odbiorców (list_id)';
        }
        listId = candidate;
      }
      return { listId, sender: formatFrom(settings.from_name, fromEmail), replyTo: replyTo || null };
    },

    async send(target, content) {
      // Idempotency-Key Resend obsluguje tylko dla e-maili (docs: dashboard/emails/idempotency-keys),
      // nie dla broadcastow - jednokrotna wysylke wydania gwarantuje rezerwacja draft -> sending w rdzeniu.
      const body: Record<string, unknown> = {
        segment_id: target.listId,
        from: target.sender,
        subject: content.subject.slice(0, 998),
        html: content.html,
        text: content.plain,
        name: content.name.slice(0, 256),
        send: true,
      };
      if (target.replyTo) body.reply_to = target.replyTo;
      const r = await resendRequest('/broadcasts', { method: 'POST', body: JSON.stringify(body) });
      if (!r.ok) return resendFailure(r);
      const id = (r.body as { id?: unknown } | null)?.id;
      return { ok: true, value: { newsletterId: typeof id === 'string' && UUID_RE.test(id) ? id : null } };
    },

    async sendTest(target, content, email) {
      const subject = `${TEST_PREFIX} ${content.subject}`.slice(0, 998);
      const html = applyMergeTags(content.html, TEST_MERGE_TAGS);
      const text = applyMergeTags(content.plain, TEST_MERGE_TAGS);
      const body: Record<string, unknown> = { from: target.sender, to: [email], subject, html, text };
      if (target.replyTo) body.reply_to = target.replyTo;
      // Ten sam adres i ta sama tresc w ciagu 24 h = jedna wysylka (podwojne klikniecie nie
      // wysle drugiej kopii); zmieniona tresc ma nowy klucz.
      const idempotencyKey = `newsletter-test/${await sha256Hex(`${email}\n${subject}\n${html}\n${text}`)}`;
      const r = await resendRequest('/emails', { method: 'POST', body: JSON.stringify(body), idempotencyKey });
      if (!r.ok) return resendFailure(r);
      const id = (r.body as { id?: unknown } | null)?.id;
      return { ok: true, value: { newsletterId: typeof id === 'string' ? id : null, audit: {} } };
    },

    parseNewsletterId: (raw) => (typeof raw === 'string' && UUID_RE.test(raw) ? raw : null),

    async deleteNewsletter(id) {
      const r = await resendRequest(`/broadcasts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (r.ok || r.status === 404) return { ok: true, value: null };
      if (r.status === 400 || r.status === 409 || r.status === 422) {
        // Usunac mozna tylko szkic albo zaplanowany broadcast (docs: broadcasts/delete-broadcast).
        return {
          ...resendFailure(r),
          httpStatus: 409,
          message: 'Wysłanego newslettera nie można usunąć w Resend - usunąć można tylko szkic albo zaplanowaną wysyłkę.',
        };
      }
      return resendFailure(r);
    },

    pickContactList(raw) {
      const candidate = raw == null || raw === '' ? settings.segment_id : raw;
      return typeof candidate === 'string' && UUID_RE.test(candidate) ? candidate : null;
    },

    async syncContact(contact, listId) {
      const path = `/contacts/${encodeURIComponent(contact.email)}`;
      const names: Record<string, string> = {};
      if (contact.firstName) names.first_name = contact.firstName.slice(0, 255);
      if (contact.lastName) names.last_name = contact.lastName.slice(0, 255);

      const existing = await resendRequest(path);
      if (existing.status === 404) {
        const created = await resendRequest('/contacts', {
          method: 'POST',
          body: JSON.stringify({ email: contact.email, ...names, unsubscribed: false, segments: [{ id: listId }] }),
        });
        if (!created.ok) return resendFailure(created);
        return { ok: true, value: { providerContactId: null, listId } };
      }
      if (!existing.ok) return resendFailure(existing);

      // Istniejacy kontakt: bez zmiany `unsubscribed`. Kontakty sa globalne, a wypisanie linkiem
      // {{{RESEND_UNSUBSCRIBE_URL}}} nie wraca do aplikacji - nadpisanie na false zapisaloby
      // ponownie osobe, ktora sama sie wypisala.
      if (Object.keys(names).length > 0) {
        const updated = await resendRequest(path, { method: 'PATCH', body: JSON.stringify(names) });
        if (!updated.ok) return resendFailure(updated);
      }
      const added = await resendRequest(`${path}/segments/${encodeURIComponent(listId)}`, { method: 'POST' });
      if (!added.ok && added.status !== 409) return resendFailure(added);
      return { ok: true, value: { providerContactId: null, listId } };
    },

    async unsyncContact(contact) {
      // Usuniecie calego kontaktu, nie tylko wypisanie z segmentu: kontakty Resend sa globalne,
      // wiec po samym DELETE /contacts/{email}/segments/{id} adres zostalby u dostawcy i mogl
      // trafic do broadcastu innego segmentu. Wycofana zgoda = brak dalszych wysylek i brak
      // danych osobowych u procesora (jak DELETE /contacts/{id} w GetResponse).
      const r = await resendRequest(`/contacts/${encodeURIComponent(contact.email)}`, { method: 'DELETE' });
      if (r.status === 404) return { ok: true, value: { removed: false, providerContactId: null } };
      if (!r.ok) return resendFailure(r);
      const id = (r.body as { contact?: unknown } | null)?.contact;
      return { ok: true, value: { removed: true, providerContactId: typeof id === 'string' ? id : null } };
    },
  };
}
