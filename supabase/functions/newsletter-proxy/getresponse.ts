// Adapter GetResponse API v3 (https://api.getresponse.com/v3), klucz getresponse_api_key,
// ustawienia getresponse_* w app_settings: listy = campaigns, nadawcy = from-fields, kontakty
// z contacts.gr_contact_id, kontakt testowy dodawany na czas wysylki testowej i usuwany po jej
// zakonczeniu.
//
// Kazde ID zasobu GR (lista, from-field, newsletter, kontakt) musi pasowac do GR_ID_RE i jest
// dodatkowo encodeURIComponent w sciezce (brak path traversal).

import { errorSummary } from '../_shared/log-safe.ts';
import {
  type ContactData,
  type HttpResult,
  type NewsletterAdapter,
  type NewsletterStatus,
  type NormalizedNewsletter,
  type ProviderFailure,
  type SendContent,
  type SendTarget,
  readBody,
  TEST_PREFIX,
  upstreamFailure,
} from './provider.ts';
import { applyMergeTags, TEST_MERGE_TAGS } from './tokens.ts';

const GR_BASE = 'https://api.getresponse.com/v3';
const GR_ID_RE = /^[A-Za-z0-9]{1,32}$/;
// Sprzatanie kontaktu testowego: max czas czekania na zakonczenie wysylki (sendMetrics.status
// = 'finished'). Ponizej limitu wall-clock Edge Functions (150 s na planie Free).
const TEST_CLEANUP_MAX_WAIT_MS = 110_000;
const TEST_CLEANUP_POLL_MS = 5_000;

// Supabase Edge Runtime: zadania w tle po wyslaniu odpowiedzi.
declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;

export interface GrSettings {
  default_list_id: string;
  from_field_id: string;
  from_email: string;
  from_name: string;
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

const FAILED_STATUSES: Record<string, true> = { draft: true, failed: true, error: true, canceled: true, cancelled: true };

/**
 * Newsletter z GET /newsletters w ksztalcie znormalizowanym. GR v3 nie zwraca statusu 'sent':
 * `status` to stan zasobu (np. 'enabled'), a postep wysylki jest w sendMetrics.status
 * ('scheduled' | 'in_progress' | 'finished'). Bez sendMetrics wyslany = sendOn w przeszlosci.
 * Wysylka w toku (in_progress) liczy sie jako wyslana (sent_at = sendOn), jak dawna heurystyka
 * Pulsu. null = element bez newsletterId.
 */
export function normalizeGrNewsletter(item: unknown, now: number): NormalizedNewsletter | null {
  if (typeof item !== 'object' || item === null) return null;
  const n = item as {
    newsletterId?: unknown;
    name?: unknown;
    subject?: unknown;
    status?: unknown;
    createdOn?: unknown;
    sendOn?: unknown;
    sendMetrics?: { status?: unknown } | null;
  };
  if (typeof n.newsletterId !== 'string' || !n.newsletterId) return null;
  const name = typeof n.name === 'string' ? n.name : '';
  const subject = typeof n.subject === 'string' ? n.subject : '';
  const resourceStatus = typeof n.status === 'string' ? n.status.toLowerCase() : '';
  const metrics = typeof n.sendMetrics?.status === 'string' ? n.sendMetrics.status.toLowerCase() : null;
  const sendTime = typeof n.sendOn === 'string' ? new Date(n.sendOn).getTime() : Number.NaN;
  const sendOn = Number.isNaN(sendTime) ? null : new Date(sendTime).toISOString();
  const createdTime = typeof n.createdOn === 'string' ? new Date(n.createdOn).getTime() : Number.NaN;

  let status: NewsletterStatus;
  if (FAILED_STATUSES[resourceStatus]) {
    status = resourceStatus === 'draft' ? 'draft' : 'unknown';
  } else if (metrics) {
    status = metrics === 'finished' ? 'sent' : metrics === 'in_progress' ? 'sending' : metrics === 'scheduled' ? 'scheduled' : 'unknown';
  } else if (sendOn) {
    status = sendTime <= now ? 'sent' : 'scheduled';
  } else {
    status = 'unknown';
  }

  return {
    id: n.newsletterId,
    name,
    subject,
    created_at: Number.isNaN(createdTime) ? null : new Date(createdTime).toISOString(),
    sent_at: status === 'sent' || status === 'sending' ? sendOn : null,
    status,
    is_test: subject.startsWith(TEST_PREFIX) || name.startsWith(TEST_PREFIX),
  };
}

/**
 * ID zasobu GR z payloadu: brak (null/undefined/'') -> fallback (np. z ustawien).
 * Zwraca null, gdy wynik nie pasuje do GR_ID_RE (zly format albo brak i pusty fallback).
 */
function pickGrId(value: unknown, fallback = ''): string | null {
  const candidate = value == null || value === '' ? fallback : value;
  return typeof candidate === 'string' && GR_ID_RE.test(candidate) ? candidate : null;
}

function grCode(body: unknown): string | null {
  return errorSummary(body).code ?? null;
}

/** Blad GR: czytelny powod dla klucza i limitu, reszta - komunikat operacji z rdzenia. */
function grFailure(r: HttpResult): ProviderFailure {
  const message =
    r.status === 401 || r.status === 403
      ? 'Klucz API GetResponse jest nieprawidłowy albo nie ma uprawnień.'
      : r.status === 429
        ? 'Przekroczono limit zapytań GetResponse. Spróbuj za chwilę.'
        : null;
  return upstreamFailure(r, grCode(r.body), message);
}

export function createGetResponseAdapter(apiKey: string, settings: GrSettings): NewsletterAdapter {
  async function grRequest(path: string, init?: RequestInit): Promise<HttpResult> {
    const res = await fetch(`${GR_BASE}${path}`, {
      ...init,
      headers: {
        'X-Auth-Token': `api-key ${apiKey}`,
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });
    return { ok: res.ok, status: res.status, body: await readBody(res) };
  }

  /** contactId kontaktu o danym emailu na liscie GR (albo null). */
  async function findListContactId(email: string, listId: string): Promise<string | null> {
    const sp = new URLSearchParams({
      'query[email]': email,
      'query[campaignId]': listId,
      fields: 'contactId,email',
      perPage: '1',
    });
    const r = await grRequest(`/contacts?${sp}`);
    if (!r.ok) {
      console.error('GR contact search error', r.status, grCode(r.body) ?? '');
      return null;
    }
    const id = (r.body as Array<{ contactId?: unknown }> | null)?.[0]?.contactId;
    return typeof id === 'string' && GR_ID_RE.test(id) ? id : null;
  }

  /**
   * Usuwa z listy GR kontakt dodany wylacznie na potrzeby wysylki testowej.
   * Czeka (max TEST_CLEANUP_MAX_WAIT_MS) az GR zakonczy wysylke (sendMetrics.status='finished'),
   * zeby nie przerwac dostarczania; po przekroczeniu czasu usuwa mimo to - adres testowy nie moze
   * zostac na produkcyjnej liscie (RODO). Gdy contactId nie jest jeszcze znany (dodawanie w GR
   * jest async), najpierw go wyszukuje.
   */
  async function removeTestContact(
    email: string,
    listId: string,
    contactId: string | null,
    newsletterId: string | null,
  ): Promise<void> {
    const deadline = Date.now() + TEST_CLEANUP_MAX_WAIT_MS;
    let id = contactId;
    let sendFinished = newsletterId === null;
    while (Date.now() < deadline && (!id || !sendFinished)) {
      await sleep(TEST_CLEANUP_POLL_MS);
      if (!id) id = await findListContactId(email, listId);
      if (!sendFinished && newsletterId) {
        const r = await grRequest(`/newsletters/${encodeURIComponent(newsletterId)}?fields=newsletterId,sendMetrics`);
        const status = (r.body as { sendMetrics?: { status?: unknown } } | null)?.sendMetrics?.status;
        sendFinished = r.ok && status === 'finished';
      }
    }
    if (!id) id = await findListContactId(email, listId);
    if (!id) {
      console.error('GR test contact cleanup: contact not found');
      return;
    }
    const del = await grRequest(`/contacts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!del.ok && del.status !== 404) {
      console.error('GR test contact cleanup failed', del.status, grCode(del.body) ?? '');
    }
  }

  /** Uruchamia sprzatanie w tle (EdgeRuntime.waitUntil), a bez Edge Runtime - synchronicznie. */
  async function scheduleTestContactCleanup(cleanup: Promise<void>): Promise<void> {
    const guarded = cleanup.catch((err) => console.error('GR test contact cleanup error', errorSummary(err)));
    if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime) {
      EdgeRuntime.waitUntil(guarded);
    } else {
      await guarded;
    }
  }

  function createdId(body: unknown): string | null {
    const id = (body as { newsletterId?: unknown } | null)?.newsletterId;
    return typeof id === 'string' && GR_ID_RE.test(id) ? id : null;
  }

  return {
    provider: 'getresponse',
    mergeTags: { firstName: '[[firstname]]', unsubscribeUrl: '[[remove]]' },
    storesContactId: true,
    summary: {
      has_default_list: Boolean(settings.default_list_id),
      has_sender: Boolean(settings.from_field_id),
      from_name: settings.from_name,
      from_email: settings.from_email,
    },

    async checkStatus() {
      const r = await grRequest('/accounts');
      if (!r.ok) return grFailure(r);
      const account = r.body as { companyName?: unknown; email?: unknown } | null;
      return {
        ok: true,
        value: {
          name: typeof account?.companyName === 'string' ? account.companyName : null,
          email: typeof account?.email === 'string' ? account.email : null,
        },
      };
    },

    async listLists() {
      const r = await grRequest('/campaigns?fields=campaignId,name,description,createdOn');
      if (!r.ok) return grFailure(r);
      const lists = (Array.isArray(r.body) ? r.body : []).flatMap((c: { campaignId?: unknown; name?: unknown }) =>
        typeof c?.campaignId === 'string' ? [{ id: c.campaignId, name: typeof c.name === 'string' ? c.name : c.campaignId }] : [],
      );
      return { ok: true, value: lists };
    },

    async listSenders() {
      const r = await grRequest('/from-fields?fields=fromFieldId,name,email,isActive');
      if (!r.ok) return grFailure(r);
      const senders = (Array.isArray(r.body) ? r.body : []).flatMap(
        (f: { fromFieldId?: unknown; name?: unknown; email?: unknown; isActive?: unknown }) =>
          typeof f?.fromFieldId === 'string' && f.isActive !== false && f.isActive !== 'false'
            ? [{ id: f.fromFieldId, name: typeof f.name === 'string' ? f.name : '', email: typeof f.email === 'string' ? f.email : '' }]
            : [],
      );
      return { ok: true, value: { senders, domains: [] } };
    },

    async listNewsletters(page, perPage) {
      const params = new URLSearchParams({
        'sort[sendOn]': 'desc',
        perPage: String(perPage),
        page: String(page),
        fields: 'newsletterId,name,subject,status,createdOn,sendOn,sendSettings,sendMetrics',
      });
      const r = await grRequest(`/newsletters?${params}`);
      if (!r.ok) return grFailure(r);
      const now = Date.now();
      const newsletters = (Array.isArray(r.body) ? r.body : []).flatMap((item) => {
        const n = normalizeGrNewsletter(item, now);
        return n ? [n] : [];
      });
      return { ok: true, value: newsletters };
    },

    resolveTarget(listIdRaw, senderIdRaw) {
      const listId = pickGrId(listIdRaw, settings.default_list_id);
      const fromFieldId = pickGrId(senderIdRaw, settings.from_field_id);
      if (!listId) return 'Brak lub nieprawidlowa lista odbiorcow (list_id)';
      if (!fromFieldId) return 'Brak lub nieprawidlowy nadawca (sender_id) - skonfiguruj w Integracje → Newsletter';
      return { listId, sender: fromFieldId, replyTo: null };
    },

    async send(target: SendTarget, content: SendContent) {
      const listId = target.listId as string;
      const r = await grRequest('/newsletters', {
        method: 'POST',
        body: JSON.stringify({
          name: content.name.slice(0, 128),
          subject: content.subject.slice(0, 256),
          campaign: { campaignId: listId },
          fromField: { fromFieldId: target.sender },
          content: { html: content.html, plain: content.plain },
          sendSettings: { selectedCampaigns: [listId] },
        }),
      });
      if (!r.ok) return grFailure(r);
      return { ok: true, value: { newsletterId: createdId(r.body) } };
    },

    async sendTest(target: SendTarget, content: SendContent, email: string) {
      // Adres testowy nie moze zostac na produkcyjnej liscie (RODO). GR API v3 nie ma
      // wysylki na dowolny adres - newsletter musi trafic do kontaktu z listy kampanii
      // (sendSettings.selectedContacts). Dlatego:
      //  1. kontakt juz obecny na liscie -> uzywamy go i NIE usuwamy;
      //  2. brak kontaktu -> dodajemy go tylko na czas testu i po zakonczeniu wysylki
      //     (sendMetrics.status='finished', max TEST_CLEANUP_MAX_WAIT_MS) usuwamy w tle
      //     (EdgeRuntime.waitUntil); przy bledzie tworzenia newslettera usuwamy od razu.
      const listId = target.listId as string;
      let contactId = await findListContactId(email, listId);
      let createdForTest = false;
      if (!contactId) {
        // 202 = przyjete (async); 409 = juz istnieje (rownolegle dodany) -> nie nasz
        const addR = await grRequest('/contacts', {
          method: 'POST',
          body: JSON.stringify({ email, campaign: { campaignId: listId } }),
        });
        if (!addR.ok && addR.status !== 409) {
          const failure = grFailure(addR);
          return { ...failure, message: failure.message ?? 'Nie udalo sie dodac adresu testowego do listy w GetResponse' };
        }
        createdForTest = addR.ok;
        // Dodawanie w GR jest async - kilka prob odczytu contactId.
        for (let attempt = 0; attempt < 5 && !contactId; attempt++) {
          await sleep(800);
          contactId = await findListContactId(email, listId);
        }
      }

      if (!contactId) {
        if (createdForTest) await scheduleTestContactCleanup(removeTestContact(email, listId, null, null));
        return {
          ok: false,
          httpStatus: 409,
          upstreamStatus: null,
          code: null,
          message: 'GetResponse jeszcze nie przetworzyl adresu testowego. Sprobuj ponownie za chwile.',
        };
      }

      // Newsletter kierowany TYLKO do tego kontaktu (selectedContacts).
      const r = await grRequest('/newsletters', {
        method: 'POST',
        body: JSON.stringify({
          name: `${TEST_PREFIX} ${content.name.slice(0, 118)}`.slice(0, 128),
          subject: `${TEST_PREFIX} ${content.subject}`.slice(0, 256),
          campaign: { campaignId: listId },
          fromField: { fromFieldId: target.sender },
          content: {
            html: applyMergeTags(content.html, TEST_MERGE_TAGS),
            plain: applyMergeTags(content.plain, TEST_MERGE_TAGS),
          },
          sendSettings: { selectedContacts: [contactId] },
        }),
      });

      if (!r.ok) {
        if (createdForTest) {
          await removeTestContact(email, listId, contactId, null).catch((err) =>
            console.error('GR test contact cleanup error', errorSummary(err)),
          );
        }
        return grFailure(r);
      }

      const newsletterId = createdId(r.body);
      if (createdForTest) {
        await scheduleTestContactCleanup(removeTestContact(email, listId, contactId, newsletterId));
      }
      return {
        ok: true,
        value: {
          newsletterId,
          audit: { test_contact: createdForTest ? 'temporary_removed_after_send' : 'existing_on_list' },
        },
      };
    },

    parseNewsletterId: (raw) => pickGrId(raw),

    async deleteNewsletter(id) {
      const r = await grRequest(`/newsletters/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!r.ok && r.status !== 404) return grFailure(r);
      return { ok: true, value: null };
    },

    pickContactList: (raw) => pickGrId(raw, settings.default_list_id),

    async syncContact(contact: ContactData, listId: string) {
      const name = [contact.firstName, contact.lastName].filter((s) => s.length > 0).join(' ');
      const addBody: Record<string, unknown> = { email: contact.email, campaign: { campaignId: listId } };
      if (name) addBody.name = name;
      // 202 Accepted = async, 409 = juz istnieje
      const addR = await grRequest('/contacts', { method: 'POST', body: JSON.stringify(addBody) });
      if (!addR.ok && addR.status !== 409) return grFailure(addR);
      // contactId z GR (API jest async - szukamy po emailu)
      return { ok: true, value: { providerContactId: await findListContactId(contact.email, listId), listId } };
    },

    async unsyncContact(contact: ContactData, listId: string | null) {
      // Zapisany gr_contact_id (kolumna edytowalna przez REST) jest uzywany tylko, gdy kontakt
      // w GR ma ten sam email co kontakt w bazie; inaczej wyszukanie po emailu z bazy.
      let targetId: string | null = null;
      const storedId = pickGrId(contact.storedProviderId);
      if (storedId) {
        const check = await grRequest(`/contacts/${encodeURIComponent(storedId)}?fields=contactId,email`);
        const grEmail = (check.body as { email?: unknown } | null)?.email;
        if (check.ok && typeof grEmail === 'string' && grEmail.trim().toLowerCase() === contact.email.toLowerCase()) {
          targetId = storedId;
        } else if (!check.ok && check.status !== 404) {
          return grFailure(check);
        }
      }
      if (!targetId && listId) targetId = await findListContactId(contact.email, listId);
      if (!targetId) return { ok: true, value: { removed: false, providerContactId: null } };

      const delR = await grRequest(`/contacts/${encodeURIComponent(targetId)}`, { method: 'DELETE' });
      if (!delR.ok && delR.status !== 404) return grFailure(delR);
      return { ok: true, value: { removed: true, providerContactId: targetId } };
    },
  };
}
