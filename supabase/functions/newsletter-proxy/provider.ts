// Wspolny interfejs adapterow dostawcow newslettera (getresponse.ts, resend.ts).
// Rdzen (index.ts) odpowiada za autoryzacje, RLS, audyt i rezerwacje wydan; adapter tylko tlumaczy
// operacje na API dostawcy i zwraca ksztalty znormalizowane (bez obiektow API dostawcy).

import type { MergeTags } from './tokens.ts';

/** Ta sama lista co NEWSLETTER_PROVIDERS w src/lib/integration-providers.ts. */
export const NEWSLETTER_PROVIDERS = ['getresponse', 'resend'] as const;
export type NewsletterProviderId = (typeof NEWSLETTER_PROVIDERS)[number];
export const DEFAULT_NEWSLETTER_PROVIDER: NewsletterProviderId = 'getresponse';

/** Sekret w Vault z kluczem API dostawcy (NEWSLETTER_PROVIDER_SECRET w integration-providers.ts). */
export const NEWSLETTER_PROVIDER_SECRET: Record<NewsletterProviderId, string> = {
  getresponse: 'getresponse_api_key',
  resend: 'newsletter_resend_api_key',
};

export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const TEST_PREFIX = '[TEST]';

export type NewsletterStatus = 'draft' | 'scheduled' | 'sending' | 'sent' | 'unknown';

export interface NormalizedNewsletter {
  id: string;
  name: string;
  subject: string;
  created_at: string | null;
  /** != null tylko dla faktycznie wyslanych. */
  sent_at: string | null;
  status: NewsletterStatus;
  is_test: boolean;
}

export interface SettingsSummary {
  has_default_list: boolean;
  has_sender: boolean;
  from_name: string;
  from_email: string;
}

/** Blad operacji u dostawcy albo lokalna odmowa adaptera; rdzen zwraca { error, status }. */
export interface ProviderFailure {
  ok: false;
  /** Status odpowiedzi proxy (502 = blad dostawcy). */
  httpStatus: number;
  /** Status HTTP dostawcy (null = odmowa lokalna, bez zapytania). */
  upstreamStatus: number | null;
  /** Kod bledu dostawcy - jedyna informacja z odpowiedzi dostawcy trafiajaca do logu. */
  code: string | null;
  /** Czytelny powod dla klienta (null = rdzen uzyje komunikatu operacji). */
  message: string | null;
  /** Body odpowiedzi dostawcy - tylko do audytu nieudanej wysylki, nigdy do logu. */
  body?: unknown;
}

export type ProviderResult<T> = { ok: true; value: T } | ProviderFailure;

/** Lista odbiorcow i nadawca wysylki po walidacji (opaque dla rdzenia poza audytem). */
export interface SendTarget {
  /** GR: campaignId; Resend: segment_id (null w wysylce testowej). */
  listId: string | null;
  /** GR: fromFieldId; Resend: naglowek From "Nazwa <adres>". */
  sender: string;
  replyTo: string | null;
}

export interface SendContent {
  name: string;
  subject: string;
  html: string;
  plain: string;
}

export interface ContactData {
  email: string;
  firstName: string;
  lastName: string;
  /** contacts.gr_contact_id (zapisany przez adapter GR; Resend ignoruje). */
  storedProviderId: string | null;
}

export interface SyncOutcome {
  /** Id kontaktu do zapisania w contacts.gr_contact_id (tylko adapter z storesContactId). */
  providerContactId: string | null;
  listId: string;
}

export interface UnsyncOutcome {
  /** false = kontaktu nie bylo u dostawcy (skipped). */
  removed: boolean;
  /** Id usunietego kontaktu u dostawcy (do audytu), gdy dostawca je zwraca. */
  providerContactId: string | null;
}

export interface TestSendOutcome {
  newsletterId: string | null;
  /** Dodatkowe pola audytu newsletter.send_test. */
  audit: Record<string, unknown>;
}

export interface NewsletterAdapter {
  provider: NewsletterProviderId;
  mergeTags: MergeTags;
  /** Czy id kontaktu u dostawcy jest zapisywane w contacts.gr_contact_id. */
  storesContactId: boolean;
  summary: SettingsSummary;

  checkStatus(): Promise<ProviderResult<{ name: string | null; email: string | null }>>;
  listLists(): Promise<ProviderResult<{ id: string; name: string }[]>>;
  listSenders(): Promise<
    ProviderResult<{ senders: { id: string; name: string; email: string }[]; domains: { name: string; verified: boolean }[] }>
  >;
  listNewsletters(page: number, perPage: number): Promise<ProviderResult<NormalizedNewsletter[]>>;

  /** Lista i nadawca z payloadu (albo ustawien); string = blad walidacji (400). */
  resolveTarget(listIdRaw: unknown, senderIdRaw: unknown, forTest: boolean): SendTarget | string;
  /** Wysylka na liste (tresc juz z tagami dostawcy). */
  send(target: SendTarget, content: SendContent): Promise<ProviderResult<{ newsletterId: string | null }>>;
  /** Wysylka testowa na jeden adres (tresc z TEST_MERGE_TAGS i prefiksem [TEST] po stronie adaptera). */
  sendTest(target: SendTarget, content: SendContent, email: string): Promise<ProviderResult<TestSendOutcome>>;
  /** null = nieprawidlowy format id. */
  parseNewsletterId(raw: unknown): string | null;
  deleteNewsletter(id: string): Promise<ProviderResult<null>>;

  /** null = brak/nieprawidlowa lista (dla dostawcy, ktory jej wymaga). */
  pickContactList(raw: unknown): string | null;
  syncContact(contact: ContactData, listId: string): Promise<ProviderResult<SyncOutcome>>;
  unsyncContact(contact: ContactData, listId: string | null): Promise<ProviderResult<UnsyncOutcome>>;
}

/** Odpowiedz HTTP dostawcy: body JSON albo tekst (null przy pustym). */
export interface HttpResult {
  ok: boolean;
  status: number;
  body: unknown;
}

export async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function upstreamFailure(r: HttpResult, code: string | null, message: string | null): ProviderFailure {
  return { ok: false, httpStatus: 502, upstreamStatus: r.status, code, message, body: r.body };
}

/** Tekst z HTML, gdy klient nie podal wersji plain. */
export function plainFromHtml(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100_000);
}
