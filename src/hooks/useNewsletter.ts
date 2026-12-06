import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { FunctionsHttpError } from '@supabase/supabase-js';
import { supabase } from '@/integrations/supabase/client';
import { SECRET_SETTINGS_STATUS_KEY, saveSecretSetting } from '@/hooks/useSecretSettings';
import { INSTANCE } from '@/lib/instance';
import {
  DEFAULT_NEWSLETTER_PROVIDER,
  NEWSLETTER_PROVIDER_LABELS,
  NEWSLETTER_PROVIDER_SECRET,
  NEWSLETTER_PROVIDER_SETTING,
  isNewsletterProvider,
  type NewsletterProviderId,
} from '@/lib/integration-providers';

// Newsletter przez dostawcę wybranego w panelu (Integracje → Newsletter): GetResponse albo Resend.
// Przeglądarka rozmawia tylko z Edge Function newsletter-proxy, która wybiera dostawcę
// (app_settings.newsletter_provider), czyta jego klucz z Vault i zwraca odpowiedzi znormalizowane
// (bez kształtów API dostawcy).

/** Wspólny prefiks zapytań newslettera - zmiana dostawcy resetuje je wszystkie. */
const ROOT_KEY = ['newsletter'] as const;
const KEYS = {
  settings: [...ROOT_KEY, 'settings'],
  status: [...ROOT_KEY, 'status'],
  lists: [...ROOT_KEY, 'lists'],
  senders: [...ROOT_KEY, 'senders'],
  history: [...ROOT_KEY, 'history'],
} as const;

// ============================================================================
// Ustawienia (app_settings) - odczyt i zapis tylko Poseł (RLS).
// Klucze API (NEWSLETTER_PROVIDER_SECRET) są write-only: status przez useSecretSettingsStatus,
// zapis przez set_secret_setting. Tu tylko ustawienia niesekretne i wybór dostawcy.
// ============================================================================

export interface GetResponseSettings {
  default_list_id: string;
  from_field_id: string;
  from_name: string;
  from_email: string;
  reply_to_email: string;
}

export interface ResendNewsletterSettings {
  segment_id: string;
  from_email: string;
  from_name: string;
  reply_to_email: string;
}

export interface NewsletterSettings {
  /** Aktywny dostawca (brak wiersza = DEFAULT_NEWSLETTER_PROVIDER). */
  provider: NewsletterProviderId;
  getresponse: GetResponseSettings;
  resend: ResendNewsletterSettings;
}

const GR_SETTING_KEYS: Record<keyof GetResponseSettings, string> = {
  default_list_id: 'getresponse_default_list_id',
  from_field_id: 'getresponse_from_field_id',
  from_name: 'getresponse_from_name',
  from_email: 'getresponse_from_email',
  reply_to_email: 'getresponse_reply_to_email',
};

const RESEND_SETTING_KEYS: Record<keyof ResendNewsletterSettings, string> = {
  segment_id: 'newsletter_resend_segment_id',
  from_email: 'newsletter_resend_from_email',
  from_name: 'newsletter_resend_from_name',
  reply_to_email: 'newsletter_resend_reply_to_email',
};

export function useNewsletterSettings(enabled = true) {
  return useQuery<NewsletterSettings>({
    queryKey: KEYS.settings,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('app_settings')
        .select('key,value')
        .in('key', [
          NEWSLETTER_PROVIDER_SETTING,
          ...Object.values(GR_SETTING_KEYS),
          ...Object.values(RESEND_SETTING_KEYS),
        ]);
      if (error) throw error;

      const rows = data ?? [];
      const values = new Map(rows.map((row) => [row.key, typeof row.value === 'string' ? row.value : '']));
      const provider = rows.find((row) => row.key === NEWSLETTER_PROVIDER_SETTING)?.value;
      return {
        provider: isNewsletterProvider(provider) ? provider : DEFAULT_NEWSLETTER_PROVIDER,
        getresponse: Object.fromEntries(
          Object.entries(GR_SETTING_KEYS).map(([field, key]) => [field, values.get(key) ?? '']),
        ) as unknown as GetResponseSettings,
        resend: Object.fromEntries(
          Object.entries(RESEND_SETTING_KEYS).map(([field, key]) => [field, values.get(key) ?? '']),
        ) as unknown as ResendNewsletterSettings,
      };
    },
    enabled,
    staleTime: 5 * 60_000,
  });
}

/** Domyślne cele wysyłki aktywnego dostawcy z ustawień (lista / segment, nadawca GR, adres nadawcy). */
export function newsletterTargetDefaults(settings: NewsletterSettings | undefined, provider: NewsletterProviderId | null) {
  if (!settings || !provider) return { listId: '', senderId: '', fromEmail: '', fromName: '' };
  return provider === 'getresponse'
    ? {
        listId: settings.getresponse.default_list_id,
        senderId: settings.getresponse.from_field_id,
        fromEmail: settings.getresponse.from_email,
        fromName: settings.getresponse.from_name,
      }
    : {
        listId: settings.resend.segment_id,
        senderId: '',
        fromEmail: settings.resend.from_email,
        fromName: settings.resend.from_name,
      };
}

interface SaveBase {
  /** undefined = bez zmian; pusty string / null = usuń klucz; inaczej nowy klucz dostawcy. */
  api_key?: string | null;
  /** Ustaw tego dostawcę jako aktywnego (app_settings.newsletter_provider). */
  activate?: boolean;
}

export type NewsletterSettingsSave =
  | (SaveBase & { provider: 'getresponse'; patch?: Partial<GetResponseSettings> })
  | (SaveBase & { provider: 'resend'; patch?: Partial<ResendNewsletterSettings> });

/** Zapis klucza, ustawień i (opcjonalnie) wyboru dostawcy - jedna akcja "Zapisz" karty dostawcy. */
export function useSaveNewsletterSettings() {
  const qc = useQueryClient();
  return useMutation<void, Error, NewsletterSettingsSave>({
    mutationFn: async (input) => {
      // Najpierw klucz: po przełączeniu dostawcy proxy od razu ma czym sprawdzić połączenie.
      if (input.api_key !== undefined) {
        await saveSecretSetting(NEWSLETTER_PROVIDER_SECRET[input.provider], input.api_key);
      }
      const keys: Record<string, string> =
        input.provider === 'getresponse' ? GR_SETTING_KEYS : RESEND_SETTING_KEYS;
      const rows: { key: string; value: string }[] = Object.entries(input.patch ?? {})
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        .map(([field, value]) => ({ key: keys[field], value: value.trim() }));
      if (input.activate) rows.push({ key: NEWSLETTER_PROVIDER_SETTING, value: input.provider });
      if (rows.length > 0) {
        const { error } = await supabase.from('app_settings').upsert(rows, { onConflict: 'key' });
        if (error) throw error;
      }
    },
    onSuccess: (_data, input) => {
      qc.invalidateQueries({ queryKey: SECRET_SETTINGS_STATUS_KEY });
      // Inny dostawca = inne listy, nadawcy i historia - bez pokazywania danych poprzedniego.
      if (input.activate) qc.resetQueries({ queryKey: ROOT_KEY });
      else qc.invalidateQueries({ queryKey: ROOT_KEY });
    },
  });
}

// ============================================================================
// Proxy (Edge Function newsletter-proxy)
// ============================================================================

type ProxyAction =
  | 'check_status'
  | 'list_lists'
  | 'list_senders'
  | 'list_newsletters'
  | 'send_newsletter'
  | 'send_test_newsletter'
  | 'delete_newsletter'
  | 'sync_contact'
  | 'unsync_contact';

/** Kody błędów proxy istotne dla interfejsu. */
export type NewsletterErrorCode =
  | 'NEWSLETTER_DISABLED'
  | 'NEWSLETTER_NOT_CONFIGURED'
  | 'NEWSLETTER_PROVIDER_UNAVAILABLE';

export class NewsletterProxyError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
    this.name = 'NewsletterProxyError';
  }
}

export function newsletterErrorCode(err: unknown): string | null {
  return err instanceof NewsletterProxyError ? err.code : null;
}

/** Brak klucza aktywnego dostawcy - synchronizacja kontaktów pomija się bez błędu. */
export function isNewsletterNotConfigured(err: unknown): boolean {
  return newsletterErrorCode(err) === 'NEWSLETTER_NOT_CONFIGURED';
}

/** Integracja nieużywalna z powodu konfiguracji (brak klucza / dostawca niedostępny / wyłączona). */
export function isNewsletterSetupError(err: unknown): boolean {
  const code = newsletterErrorCode(err);
  return (
    code === 'NEWSLETTER_NOT_CONFIGURED' ||
    code === 'NEWSLETTER_PROVIDER_UNAVAILABLE' ||
    code === 'NEWSLETTER_DISABLED'
  );
}

async function callProxy<TResponse>(action: ProxyAction, payload?: object): Promise<TResponse> {
  // INSTANCE_NEWSLETTER=off: funkcja zwraca 404 - bez zbędnego wywołania i z czytelnym komunikatem.
  if (!INSTANCE.newsletter) {
    throw new NewsletterProxyError('Integracja newslettera jest wyłączona na tej instancji.', 'NEWSLETTER_DISABLED');
  }
  const { data, error } = await supabase.functions.invoke<TResponse>('newsletter-proxy', {
    body: { action, payload },
  });
  if (error) {
    if (error instanceof FunctionsHttpError) {
      let body: { error?: string; code?: string } | null = null;
      try {
        body = (await error.context.json()) as { error?: string; code?: string };
      } catch {
        body = null;
      }
      if (body?.error) throw new NewsletterProxyError(body.error, body.code ?? null);
    }
    throw new NewsletterProxyError(error.message || 'Błąd połączenia z dostawcą newslettera', null);
  }
  if (!data) throw new NewsletterProxyError('Pusta odpowiedź proxy newslettera', null);
  return data;
}

export interface NewsletterStatus {
  ok: boolean;
  provider: NewsletterProviderId;
  /** Status HTTP dostawcy przy ok=false (np. 401 = zły klucz). */
  status?: number;
  /** Czytelny powód przy ok=false (np. klucz Resend bez uprawnień Full access). */
  error?: string;
  account?: { name: string | null; email: string | null };
  settings_summary: {
    has_api_key: true;
    has_default_list: boolean;
    has_sender: boolean;
    from_name: string;
    from_email: string;
  };
}

const statusQuery = {
  queryKey: KEYS.status,
  queryFn: () => callProxy<NewsletterStatus>('check_status'),
  staleTime: 60_000,
  retry: false,
} as const;

/** Stan połączenia z aktywnym dostawcą; `provider` rozstrzyga serwer (także dla ról bez odczytu ustawień). */
export function useNewsletterStatus(enabled = true) {
  return useQuery<NewsletterStatus>({ ...statusQuery, enabled });
}

/** Nazwa dostawcy do komunikatów; bez znanego dostawcy - "Newsletter". */
export function newsletterProviderLabel(provider: NewsletterProviderId | null | undefined): string {
  return provider ? NEWSLETTER_PROVIDER_LABELS[provider] : 'Newsletter';
}

/** Aktywny dostawca z pamięci zapytań (status z proxy, potem ustawienia Posła); bez pobierania. */
export function cachedNewsletterProvider(qc: QueryClient): NewsletterProviderId | null {
  return (
    qc.getQueryData<NewsletterStatus>(KEYS.status)?.provider ??
    qc.getQueryData<NewsletterSettings>(KEYS.settings)?.provider ??
    null
  );
}

/** Lista odbiorców: kampania (lista) GetResponse albo segment Resend. */
export interface NewsletterList {
  id: string;
  name: string;
}

export function useNewsletterLists(enabled = true) {
  return useQuery<NewsletterList[]>({
    queryKey: KEYS.lists,
    queryFn: async () => (await callProxy<{ lists: NewsletterList[] }>('list_lists')).lists ?? [],
    enabled,
    staleTime: 5 * 60_000,
  });
}

/** Nadawca GetResponse (from-field). Resend nie ma nadawców - adres w zweryfikowanej domenie. */
export interface NewsletterSender {
  id: string;
  name: string;
  email: string;
}

export interface NewsletterDomain {
  name: string;
  verified: boolean;
}

export interface NewsletterSenders {
  senders: NewsletterSender[];
  domains: NewsletterDomain[];
}

export function useNewsletterSenders(enabled = true) {
  return useQuery<NewsletterSenders>({
    queryKey: KEYS.senders,
    queryFn: async () => {
      const r = await callProxy<Partial<NewsletterSenders>>('list_senders');
      return { senders: r.senders ?? [], domains: r.domains ?? [] };
    },
    enabled,
    staleTime: 5 * 60_000,
  });
}

export type NewsletterSendStatus = 'draft' | 'scheduled' | 'sending' | 'sent' | 'unknown';

/** Wysyłka z historii dostawcy (także zrobiona bezpośrednio w jego panelu). */
export interface NewsletterHistoryItem {
  id: string;
  name: string;
  subject: string;
  created_at: string | null;
  /** Tylko dla faktycznie wysłanych. */
  sent_at: string | null;
  status: NewsletterSendStatus;
  /** Wysyłka testowa (temat z prefiksem [TEST]). */
  is_test: boolean;
}

export function useNewsletterHistory(enabled = true) {
  return useQuery<NewsletterHistoryItem[]>({
    queryKey: KEYS.history,
    queryFn: async () =>
      (await callProxy<{ newsletters: NewsletterHistoryItem[] }>('list_newsletters')).newsletters ?? [],
    enabled,
    staleTime: 60_000,
  });
}

export interface SendNewsletterInput {
  /**
   * Zapisany szkic wydania (newsletter_issues). Proxy rezerwuje go atomowo (status 'sending'),
   * temat bierze z wydania i po sukcesie u dostawcy oznacza go jako wysłany (provider,
   * provider_newsletter_id); 409 = to wydanie jest już wysyłane albo wysłane.
   */
  issue_id: string;
  subject: string;
  /** Nazwa wysyłki w panelu dostawcy. */
  name?: string;
  /** Lista / segment; brak = domyślna z ustawień. */
  list_id?: string;
  /** Nadawca GetResponse (from-field); brak = z ustawień. */
  sender_id?: string;
  html: string;
  plain: string;
}

export interface SendNewsletterResult {
  ok: true;
  provider: NewsletterProviderId;
  newsletter_id: string;
  /** false = dostawca wysłał, ale proxy nie oznaczyło wydania jako wysłanego (brak w archiwum). */
  issue_marked: boolean;
}

export function useSendNewsletter() {
  const qc = useQueryClient();
  return useMutation<SendNewsletterResult, Error, SendNewsletterInput>({
    mutationFn: (input) => callProxy<SendNewsletterResult>('send_newsletter', input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEYS.history });
      qc.invalidateQueries({ queryKey: ['newsletter-issues'] });
    },
  });
}

export interface SendTestNewsletterInput {
  /** Brak = adres konta wysyłającego. */
  email?: string;
  subject: string;
  html: string;
  plain: string;
  list_id?: string;
  sender_id?: string;
}

/** Wysyłka testowa - tylko do jednego odbiorcy, nie do całej listy. */
export function useSendTestNewsletter() {
  return useMutation<{ ok: true; email: string }, Error, SendTestNewsletterInput>({
    mutationFn: (input) => callProxy<{ ok: true; email: string }>('send_test_newsletter', input),
  });
}

export function useDeleteNewsletter() {
  const qc = useQueryClient();
  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (newsletterId) => callProxy<{ ok: true }>('delete_newsletter', { newsletter_id: newsletterId }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEYS.history });
    },
  });
}

// ============================================================================
// Synchronizacja zgód kontaktów z listą aktywnego dostawcy.
// Proxy bierze e-mail i imię kontaktu z bazy (RLS wywołującego) - wysyłamy tylko id.
// ============================================================================

interface SyncResult {
  ok: true;
  /** Powód pominięcia (np. brak e-maila). */
  skipped?: string;
}

/**
 * Status aktywnego dostawcy przed synchronizacją (z pamięci, gdy świeży): brak klucza kończy
 * synchronizację bez wywołań, a nazwa dostawcy trafia do komunikatów (cachedNewsletterProvider).
 */
const ensureStatus = (qc: QueryClient) => qc.fetchQuery(statusQuery);

export function useNewsletterSyncContact() {
  const qc = useQueryClient();
  return useMutation<SyncResult, Error, { contact_id: string; list_id?: string }>({
    mutationFn: async (input) => {
      await ensureStatus(qc);
      return callProxy<SyncResult>('sync_contact', input);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['contacts'] });
    },
  });
}

export function useNewsletterUnsyncContact() {
  const qc = useQueryClient();
  return useMutation<SyncResult, Error, { contact_id: string }>({
    mutationFn: async (input) => {
      await ensureStatus(qc);
      return callProxy<SyncResult>('unsync_contact', input);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['contacts'] });
    },
  });
}

export interface NewsletterBulkConsentInput {
  consent: boolean;
  /** Kontakty, którym masowa edycja zmieniła zgodę (z e-mailem, gdy zgoda nadana). */
  contactIds: string[];
}

export interface NewsletterBulkConsentResult {
  done: number;
  failed: number;
  /** Newsletter nieskonfigurowany - synchronizacja przerwana bez błędu (jak w formularzu kontaktu). */
  notConfigured: boolean;
}

/**
 * Synchronizacja zgód po masowej edycji: dla każdego kontaktu ta sama akcja proxy co
 * w ContactFormDialog (sync_contact / unsync_contact). Sekwencyjnie - bez zalewania API dostawcy.
 */
export function useNewsletterBulkConsentSync() {
  const qc = useQueryClient();
  return useMutation<NewsletterBulkConsentResult, Error, NewsletterBulkConsentInput>({
    mutationFn: async ({ consent, contactIds }) => {
      const result: NewsletterBulkConsentResult = { done: 0, failed: 0, notConfigured: false };
      try {
        await ensureStatus(qc);
      } catch (err) {
        if (isNewsletterNotConfigured(err)) return { ...result, notConfigured: true };
        throw err;
      }
      for (const id of contactIds) {
        try {
          await callProxy<SyncResult>(consent ? 'sync_contact' : 'unsync_contact', { contact_id: id });
          result.done += 1;
        } catch (err) {
          if (isNewsletterNotConfigured(err)) return { ...result, notConfigured: true };
          result.failed += 1;
        }
      }
      return result;
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['contacts'] });
    },
  });
}
