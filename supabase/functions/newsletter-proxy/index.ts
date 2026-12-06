// Edge Function: newsletter-proxy
//
// Proxy do dostawcy newslettera wybranego w panelu (app_settings.newsletter_provider: GetResponse
// albo Resend; brak = GetResponse) dla writera (Posel + Pracownik) z sesja aal2 (MFA). Klucze API
// w Supabase Vault (getresponse_api_key, newsletter_resend_api_key; niedostepne dla authenticated) -
// odczyt przez service_role (service_get_secrets), dzieki czemu Pracownik moze wysylac newsletter
// bez wgladu w klucz. Wywolania API dostawcy: adaptery getresponse.ts i resend.ts (provider.ts).
//
// Akcje (action w body; odpowiedzi znormalizowane, bez ksztaltow API dostawcy):
// - 'check_status'          ping klucza + podsumowanie ustawien (Integracje → Newsletter)
// - 'list_lists'            listy odbiorcow (GR campaigns / Resend segments)
// - 'list_senders'          nadawcy (GR from-fields) i domeny (Resend)
// - 'list_newsletters'      historia wysylek
// - 'send_newsletter'       wysylka zapisanego szkicu (issue_id) na liste i oznaczenie go jako wyslany
// - 'send_test_newsletter'  wysylka testowa na JEDEN adres
// - 'delete_newsletter'     usuniecie newslettera u dostawcy
// - 'sync_contact'          dodanie kontaktu (ze zgoda) do listy dostawcy
// - 'unsync_contact'        usuniecie kontaktu u dostawcy
//
// Bramki: INSTANCE_NEWSLETTER=off -> 404 NEWSLETTER_DISABLED (brak zmiennej = wlaczona, Supabase
// Cloud); NEWSLETTER_PROVIDERS (lista po przecinku; brak = wszyscy) - aktywny dostawca spoza listy
// -> 409 NEWSLETTER_PROVIDER_UNAVAILABLE (na VPS egress przepuszcza tylko hosty zatwierdzonych
// dostawcow); brak klucza aktywnego dostawcy -> 409 NEWSLETTER_NOT_CONFIGURED.
//
// Bezpieczenstwo:
// - kontakty z bazy czytane klientem wywolujacego (RLS: data_scope + aal2); service_role
//   tylko do zapisu gr_contact_id po udanym odczycie przez RLS; email/zgoda z payloadu ignorowane;
// - klient dostaje ogolne komunikaty bledow; do console.error tylko status HTTP i kod bledu
//   (dostawca, Postgres) - bez body dostawcy, tresci bledow DB, adresow i identyfikatorow kontaktow;
// - prawdziwa wysylka i usuwanie newslettera: tylko Posel/Administrator albo opiekun obszaru
//   'newsletter' (module_owners) - predykat bazy can_manage_newsletters(); wysylka testowa:
//   oni na adres aktywnego czlonka zespolu (profiles.email, is_active), pozostali writerzy
//   tylko na adres wlasnego konta (auth); limit TEST_SEND_HOURLY_LIMIT testow / h na osobe
//   (liczony z audit_log, wpis przed wysylka) - proxy nie moze sluzyc do mailingu;
// - wysylka wydania (newsletter_issues): proxy (service_role) rezerwuje szkic atomowo
//   (status 'draft' -> 'sending'), po sukcesie u dostawcy ustawia 'sent' (+ provider,
//   provider_newsletter_id), po odrzuceniu przez dostawce cofa do 'draft'; audyt newsletter.send
//   zapisuje sha256 wyslanej tresci i liste;
// - przy stronie posla (public_site_url() niepusty) wysylka wydania wymaga web_published_at
//   (wersja online opublikowana na stronie, migracja 20261121220000_site_publish.sql) - inaczej 409;
// - tresc z neutralnymi tokenami (tokens.ts) - proxy wstawia tagi dostawcy; prawdziwa wysylka bez
//   tokenu linku wypisu -> 422.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { corsHeadersFor } from '../_shared/cors.ts';
import { isCallerAal2, serviceAudit, UUID_RE } from '../_shared/auth.ts';
import { errorSummary } from '../_shared/log-safe.ts';
import { createGetResponseAdapter } from './getresponse.ts';
import { createResendAdapter } from './resend.ts';
import {
  type ContactData,
  DEFAULT_NEWSLETTER_PROVIDER,
  EMAIL_RE,
  NEWSLETTER_PROVIDER_SECRET,
  NEWSLETTER_PROVIDERS,
  type NewsletterAdapter,
  type NewsletterProviderId,
  plainFromHtml,
  type ProviderFailure,
} from './provider.ts';
import { applyMergeTags, hasUnsubscribeToken, UNSUBSCRIBE_TOKEN } from './tokens.ts';

// Limit tresci newslettera (content.html / content.plain w GetResponse API v3; Resend przyjmuje wiecej).
const MAX_CONTENT_LENGTH = 524_288;
// Wysylki testowe na osobe w ciagu godziny (audit_log 'newsletter.send_test_attempt').
const TEST_SEND_HOURLY_LIMIT = 10;

const PROVIDER_LABELS: Record<NewsletterProviderId, string> = { getresponse: 'GetResponse', resend: 'Resend' };

const SETTING_KEYS = [
  'newsletter_provider',
  'getresponse_default_list_id',
  'getresponse_from_field_id',
  'getresponse_from_name',
  'getresponse_from_email',
  'newsletter_resend_segment_id',
  'newsletter_resend_from_email',
  'newsletter_resend_from_name',
  'newsletter_resend_reply_to_email',
];

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Dostawcy dozwoleni przez operatora (NEWSLETTER_PROVIDERS); brak zmiennej = wszyscy. */
function allowedProviders(): readonly string[] {
  const raw = Deno.env.get('NEWSLETTER_PROVIDERS');
  if (raw === undefined) return NEWSLETTER_PROVIDERS;
  return raw.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean);
}

type ProviderConfig =
  | { state: 'ready'; adapter: NewsletterAdapter }
  | { state: 'unavailable' | 'not_configured'; provider: NewsletterProviderId };

/** Aktywny dostawca, jego klucz z Vault i ustawienia z app_settings. Blad odczytu = wyjatek. */
async function loadProvider(admin: SupabaseClient): Promise<ProviderConfig> {
  const { data, error } = await admin.from('app_settings').select('key,value').in('key', SETTING_KEYS);
  if (error) {
    console.error('newsletter settings read error', errorSummary(error));
    throw new Error('Nie udalo sie odczytac ustawien newslettera');
  }
  const map: Record<string, string> = {};
  for (const row of data ?? []) {
    map[row.key as string] = typeof row.value === 'string' ? row.value : JSON.stringify(row.value);
  }
  const provider = (NEWSLETTER_PROVIDERS as readonly string[]).includes(map.newsletter_provider)
    ? (map.newsletter_provider as NewsletterProviderId)
    : DEFAULT_NEWSLETTER_PROVIDER;
  if (!allowedProviders().includes(provider)) return { state: 'unavailable', provider };

  const secretKey = NEWSLETTER_PROVIDER_SECRET[provider];
  const secrets = await admin.rpc('service_get_secrets', { p_keys: [secretKey] });
  if (secrets.error) {
    console.error('newsletter secret read error', errorSummary(secrets.error));
    throw new Error('Nie udalo sie odczytac klucza newslettera');
  }
  const apiKey = ((secrets.data ?? []) as { key: string; value: string }[])
    .find((row) => row.key === secretKey)?.value.trim() ?? '';
  if (!apiKey) return { state: 'not_configured', provider };

  const adapter = provider === 'resend'
    ? createResendAdapter(apiKey, {
      segment_id: map.newsletter_resend_segment_id ?? '',
      from_email: map.newsletter_resend_from_email ?? '',
      from_name: map.newsletter_resend_from_name ?? '',
      reply_to_email: map.newsletter_resend_reply_to_email ?? '',
    })
    : createGetResponseAdapter(apiKey, {
      default_list_id: map.getresponse_default_list_id ?? '',
      from_field_id: map.getresponse_from_field_id ?? '',
      from_email: map.getresponse_from_email ?? '',
      from_name: map.getresponse_from_name ?? '',
    });
  return { state: 'ready', adapter };
}

/**
 * Czy wywolujacy moze naprawde wysylac / usuwac newslettery: public.can_manage_newsletters()
 * (Posel/Administrator albo opiekun obszaru 'newsletter'). Blad = brak dostepu (fail-closed).
 */
async function canManageNewsletters(callerClient: SupabaseClient): Promise<boolean> {
  const { data, error } = await callerClient.rpc('can_manage_newsletters');
  if (error) {
    console.error('can_manage_newsletters rpc error', errorSummary(error));
    return false;
  }
  return data === true;
}

/** Czy adres nalezy do aktywnego czlonka zespolu (profiles.email, is_active). Blad = nie. */
async function isActiveStaffEmail(adminClient: SupabaseClient, email: string): Promise<boolean> {
  const { data, error } = await adminClient
    .from('profiles')
    .select('email')
    .eq('is_active', true)
    .not('email', 'is', null);
  if (error) {
    console.error('profiles read error (test email)', errorSummary(error));
    return false;
  }
  const wanted = email.toLowerCase();
  return (data ?? []).some(
    (row) => typeof row.email === 'string' && row.email.trim().toLowerCase() === wanted,
  );
}

/** Pole tresci z payloadu: null = brak, false = zly typ albo za dlugie. */
function optionalText(value: unknown): string | null | false {
  if (value == null) return null;
  return typeof value === 'string' && value.length <= MAX_CONTENT_LENGTH ? value : false;
}

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: cors });
  }

  const json = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, 'Content-Type': 'application/json' },
    });

  // INSTANCE_NEWSLETTER=off (VPS biura bez zgody admina na egress do dostawcy newslettera): funkcja
  // nie istnieje. Brak zmiennej (Supabase Cloud) = wlaczona.
  if (Deno.env.get('INSTANCE_NEWSLETTER')?.trim().toLowerCase() === 'off') {
    return json({ error: 'Integracja newslettera jest wyłączona na tej instancji.', code: 'NEWSLETTER_DISABLED' }, 404);
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !anonKey || !serviceKey) {
      return json({ error: 'Brak konfiguracji srodowiska' }, 500);
    }

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Brak autoryzacji' }, 401);

    const callerClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false },
    });

    const { data: callerUser, error: userError } = await callerClient.auth.getUser();
    if (userError || !callerUser?.user) {
      return json({ error: 'Nie udalo sie zweryfikowac sesji' }, 401);
    }
    const callerId = callerUser.user.id;

    const { data: isWriter, error: roleError } = await callerClient.rpc('is_writer');
    if (roleError) {
      console.error('is_writer rpc error', errorSummary(roleError));
      return json({ error: 'Nie udalo sie zweryfikowac uprawnien' }, 500);
    }
    if (isWriter !== true) {
      return json({ error: 'Brak uprawnien (wymagana rola: pracownik lub posel)' }, 403);
    }

    if (!(await isCallerAal2(callerClient))) {
      return json({ error: 'Wymagane uwierzytelnienie dwuskladnikowe (2FA)' }, 403);
    }

    const body = (await req.json().catch(() => null)) as { action?: unknown; payload?: unknown } | null;
    if (!body || typeof body.action !== 'string') {
      return json({ error: 'Brak akcji (action)' }, 400);
    }
    const payload = (body.payload && typeof body.payload === 'object' ? body.payload : {}) as Record<string, unknown>;

    // Admin client (service_role) - ustawienia i klucz dostawcy, zapis contacts.gr_contact_id, audyt
    const adminClient = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

    const config = await loadProvider(adminClient);
    if (config.state !== 'ready') {
      const label = PROVIDER_LABELS[config.provider];
      return json(
        config.state === 'unavailable'
          ? {
            error: `Dostawca newslettera ${label} jest niedostępny na tej instancji. Wybierz innego w Integracje → Newsletter.`,
            code: 'NEWSLETTER_PROVIDER_UNAVAILABLE',
            provider: config.provider,
          }
          : {
            error: `Klucz API ${label} nie jest skonfigurowany. Skonfiguruj w Integracje → Newsletter.`,
            code: 'NEWSLETTER_NOT_CONFIGURED',
            provider: config.provider,
          },
        409,
      );
    }
    const adapter = config.adapter;
    const provider = adapter.provider;

    /** Blad dostawcy: do logow tylko status i kod bledu (tresc moze zawierac adresy kontaktow). */
    const providerError = (failure: ProviderFailure, message: string, context: string) => {
      if (failure.upstreamStatus !== null) {
        console.error(`newsletter provider error (${provider} ${context})`, failure.upstreamStatus, failure.code ?? '');
      }
      return json(
        failure.upstreamStatus === null
          ? { error: failure.message ?? message }
          : { error: failure.message ?? message, status: failure.upstreamStatus },
        failure.httpStatus,
      );
    };

    switch (body.action) {
      case 'check_status': {
        const settingsSummary = { has_api_key: true, ...adapter.summary };
        const r = await adapter.checkStatus();
        if (!r.ok) {
          if (r.upstreamStatus !== null) {
            console.error(`newsletter provider error (${provider} check_status)`, r.upstreamStatus, r.code ?? '');
          }
          return json(
            {
              ok: false,
              provider,
              status: r.upstreamStatus ?? undefined,
              error: r.message ?? 'Dostawca newslettera odrzucił klucz API.',
              settings_summary: settingsSummary,
            },
            200,
          );
        }
        return json({ ok: true, provider, account: r.value, settings_summary: settingsSummary }, 200);
      }

      case 'list_lists': {
        const r = await adapter.listLists();
        if (!r.ok) return providerError(r, 'Nie udalo sie pobrac list odbiorcow', 'list_lists');
        return json({ lists: r.value }, 200);
      }

      case 'list_senders': {
        const r = await adapter.listSenders();
        if (!r.ok) return providerError(r, 'Nie udalo sie pobrac nadawcow', 'list_senders');
        return json(r.value, 200);
      }

      case 'list_newsletters': {
        const perPageRaw = Number(payload.per_page ?? 50);
        const pageRaw = Number(payload.page ?? 1);
        const perPage = Number.isInteger(perPageRaw) ? Math.min(Math.max(perPageRaw, 1), 100) : 50;
        const page = Number.isInteger(pageRaw) ? Math.min(Math.max(pageRaw, 1), 100) : 1;
        const r = await adapter.listNewsletters(page, perPage);
        if (!r.ok) return providerError(r, 'Nie udalo sie pobrac historii wysylek', 'list_newsletters');
        return json({ newsletters: r.value }, 200);
      }

      case 'send_newsletter': {
        if (!(await canManageNewsletters(callerClient))) {
          return json(
            { error: 'Brak uprawnień: newsletter może wysłać tylko Poseł/Posłanka, Administrator lub opiekun obszaru Newsletter.' },
            403,
          );
        }
        const { html, issue_id: issueId } = payload;
        if (typeof html !== 'string' || !html.trim() || typeof issueId !== 'string' || !UUID_RE.test(issueId)) {
          return json({ error: 'Wymagane: html, issue_id' }, 400);
        }
        const name = optionalText(payload.name);
        const plain = optionalText(payload.plain);
        if (name === false || plain === false || html.length > MAX_CONTENT_LENGTH) {
          return json({ error: 'Tresc newslettera jest za dluga albo ma zly format' }, 400);
        }
        if (!hasUnsubscribeToken(html)) {
          return json(
            { error: `Treść newslettera nie zawiera linku wypisu (${UNSUBSCRIBE_TOKEN}). Odśwież edytor i spróbuj ponownie.` },
            422,
          );
        }
        const target = adapter.resolveTarget(payload.list_id, payload.sender_id, false);
        if (typeof target === 'string') return json({ error: target }, 400);
        const plainText = plain ?? plainFromHtml(html);

        // Strona posla (app_settings.public_site_url, A8): wersja online wydania musi byc juz
        // opublikowana na stronie (web_published_at ustawia publisher po udanym deployu), zanim mail
        // z linkiem do niej trafi na liste. Bez public_site_url (Vercel) wersje online serwuje portal.
        const [siteUrlRes, publishedRes] = await Promise.all([
          adminClient.rpc('public_site_url'),
          adminClient.from('newsletter_issues').select('web_published_at').eq('id', issueId).maybeSingle(),
        ]);
        if (siteUrlRes.error || publishedRes.error) {
          console.error('newsletter publish check error (send)', issueId, errorSummary(siteUrlRes.error ?? publishedRes.error));
          return json({ error: 'Nie udalo sie sprawdzic publikacji wersji online' }, 500);
        }
        if (
          typeof siteUrlRes.data === 'string' && siteUrlRes.data !== '' &&
          publishedRes.data && !publishedRes.data.web_published_at
        ) {
          return json({ error: 'Najpierw opublikuj wersję online na stronie posła' }, 409);
        }

        // Rezerwacja zapisanego szkicu jednym UPDATE (draft -> sending): z rownoleglych wysylek
        // tego samego wydania przechodzi jedna, a od tej chwili nikt nie zmieni tematu ani wersji
        // online (klient zmienia tylko wiersze 'draft'). Temat bierzemy z zarezerwowanego wiersza
        // (pole subject z payloadu jest ignorowane).
        const { data: reserved, error: reserveErr } = await adminClient
          .from('newsletter_issues')
          .update({ status: 'sending' })
          .eq('id', issueId)
          .eq('status', 'draft')
          .select('subject');
        if (reserveErr) {
          console.error('newsletter_issues reserve error (send)', issueId, errorSummary(reserveErr));
          return json({ error: 'Nie udalo sie zarezerwowac wydania newslettera' }, 500);
        }
        if (!reserved || reserved.length === 0) {
          const { data: existing, error: existingErr } = await adminClient
            .from('newsletter_issues')
            .select('id')
            .eq('id', issueId)
            .maybeSingle();
          if (existingErr) {
            console.error('newsletter_issues read error (send)', errorSummary(existingErr));
            return json({ error: 'Nie udalo sie odczytac wydania newslettera' }, 500);
          }
          if (!existing) return json({ error: 'Nie znaleziono wydania newslettera' }, 404);
          return json({ error: 'To wydanie jest juz wysylane albo zostalo wyslane' }, 409);
        }
        /** Zwalnia rezerwacje (sending -> draft), gdy dostawca na pewno nie przyjal wysylki. */
        const releaseIssue = async () => {
          const { error } = await adminClient
            .from('newsletter_issues')
            .update({ status: 'draft' })
            .eq('id', issueId)
            .eq('status', 'sending');
          if (error) console.error('newsletter_issues release error', issueId, errorSummary(error));
        };

        const subject = typeof reserved[0].subject === 'string' ? reserved[0].subject.trim() : '';
        if (!subject) {
          await releaseIssue();
          return json({ error: 'Wydanie nie ma tematu' }, 400);
        }
        const content = {
          name: name?.trim() || subject,
          subject,
          html: applyMergeTags(html, adapter.mergeTags),
          plain: applyMergeTags(plainText, adapter.mergeTags),
        };
        // Dowod tresci faktycznie wyslanej na liste (HTML maila nie jest przechowywany w wydaniu).
        const sendAudit = {
          provider,
          subject,
          list_id: target.listId,
          sender: target.sender,
          issue_id: issueId,
          html_sha256: await sha256Hex(content.html),
          plain_sha256: await sha256Hex(content.plain),
        };

        // Wyjatek sieci (fetch) zostawia wydanie w 'sending': wynik u dostawcy nieznany, wiec ponowna
        // wysylka TEGO wydania jest zablokowana (edytor przy kolejnej probie zapisze nowe).
        const r = await adapter.send(target, content);
        if (!r.ok) {
          await releaseIssue();
          await serviceAudit(adminClient, callerId, 'newsletter.send_failed', 'newsletter', issueId, {
            ...sendAudit,
            provider_status: r.upstreamStatus,
            provider_error: r.body ?? r.code,
          });
          return providerError(r, 'Dostawca newslettera odrzucił wysyłkę', 'send_newsletter');
        }
        const newsletterId = r.value.newsletterId;

        // Mail juz poszedl - blad oznaczenia nie cofa wysylki, klient dostaje issue_marked=false
        // (wydanie zostaje w 'sending': niepubliczne i zablokowane przed ponowna wysylka).
        const { data: marked, error: markErr } = await adminClient
          .from('newsletter_issues')
          .update({
            status: 'sent',
            sent_at: new Date().toISOString(),
            provider,
            provider_newsletter_id: newsletterId,
          })
          .eq('id', issueId)
          .eq('status', 'sending')
          .select('id');
        if (markErr) console.error('newsletter_issues mark sent error', issueId, errorSummary(markErr));
        const issueMarked = !markErr && (marked?.length ?? 0) === 1;

        await serviceAudit(adminClient, callerId, 'newsletter.send', 'newsletter', issueId, {
          ...sendAudit,
          provider_newsletter_id: newsletterId,
          issue_marked: issueMarked,
        });

        return json({ ok: true, provider, newsletter_id: newsletterId ?? '', issue_marked: issueMarked }, 200);
      }

      case 'send_test_newsletter': {
        const { subject, html } = payload;
        if (typeof subject !== 'string' || !subject.trim() || typeof html !== 'string' || !html.trim()) {
          return json({ error: 'Wymagane: subject, html' }, 400);
        }
        const name = optionalText(payload.name);
        const plain = optionalText(payload.plain);
        if (name === false || plain === false || html.length > MAX_CONTENT_LENGTH) {
          return json({ error: 'Tresc newslettera jest za dluga albo ma zly format' }, 400);
        }
        const target = adapter.resolveTarget(payload.list_id, payload.sender_id, true);
        if (typeof target === 'string') return json({ error: target }, 400);

        // Brak adresu w payloadzie = adres konta wywolujacego.
        const ownEmail = (callerUser.user.email ?? '').trim().toLowerCase();
        const email = typeof payload.email === 'string' && payload.email.trim() ? payload.email.trim() : ownEmail;
        if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
          return json({ error: 'Niepoprawny adres email testowy' }, 400);
        }
        // Wysylka testowa nie moze sluzyc do mailingu jako Posel na dowolny adres: zarzadzajacy
        // newsletterem - na adres aktywnego czlonka zespolu, pozostali - tylko na wlasny adres konta.
        const toOwnAddress = ownEmail !== '' && email.toLowerCase() === ownEmail;
        if (!toOwnAddress) {
          if (!(await canManageNewsletters(callerClient))) {
            return json(
              { error: 'Mail testowy możesz wysłać tylko na adres swojego konta. Na inne adresy zespołu wysyła Poseł/Posłanka, Administrator lub opiekun obszaru Newsletter.' },
              403,
            );
          }
          if (!(await isActiveStaffEmail(adminClient, email))) {
            return json(
              { error: 'Wysyłkę testową można wysłać tylko na adres aktywnego członka zespołu biura.' },
              403,
            );
          }
        }

        // Limit godzinowy per osoba; wpis przed wysylka - rownolegle proby od razu sie licza.
        const { count: recentTests, error: countErr } = await adminClient
          .from('audit_log')
          .select('id', { count: 'exact', head: true })
          .eq('user_id', callerId)
          .eq('action', 'newsletter.send_test_attempt')
          .gte('created_at', new Date(Date.now() - 60 * 60 * 1000).toISOString());
        if (countErr) {
          console.error('newsletter test limit count error', errorSummary(countErr));
          return json({ error: 'Nie udalo sie sprawdzic limitu wysylek testowych' }, 500);
        }
        if ((recentTests ?? 0) >= TEST_SEND_HOURLY_LIMIT) {
          return json(
            { error: `Wykorzystano limit wysyłek testowych (${TEST_SEND_HOURLY_LIMIT} na godzinę). Spróbuj później.` },
            429,
          );
        }
        const attemptLogged = await serviceAudit(adminClient, callerId, 'newsletter.send_test_attempt', 'newsletter', null, {
          provider,
          subject,
          list_id: target.listId,
          own_address: toOwnAddress,
        });
        if (!attemptLogged) {
          return json({ error: 'Nie udalo sie zapisac wysylki testowej w dzienniku' }, 500);
        }

        const r = await adapter.sendTest(
          target,
          { name: name?.trim() || subject, subject, html, plain: plain ?? plainFromHtml(html) },
          email,
        );
        if (!r.ok) {
          if (r.upstreamStatus !== null) {
            await serviceAudit(adminClient, callerId, 'newsletter.send_test_failed', 'newsletter', null, {
              provider,
              provider_status: r.upstreamStatus,
              provider_error: r.body ?? r.code,
              subject,
              list_id: target.listId,
            });
          }
          return providerError(r, 'Dostawca newslettera odrzucił wysyłkę testową', 'send_test_newsletter');
        }

        await serviceAudit(adminClient, callerId, 'newsletter.send_test', 'newsletter', null, {
          provider,
          provider_newsletter_id: r.value.newsletterId,
          subject,
          list_id: target.listId,
          test: true,
          ...r.value.audit,
        });

        return json({ ok: true, email }, 200);
      }

      case 'delete_newsletter': {
        if (!(await canManageNewsletters(callerClient))) {
          return json(
            { error: 'Brak uprawnień: newsletter może usunąć tylko Poseł/Posłanka, Administrator lub opiekun obszaru Newsletter.' },
            403,
          );
        }
        const newsletterId = adapter.parseNewsletterId(payload.newsletter_id);
        if (!newsletterId) return json({ error: 'Brak lub nieprawidlowy newsletter_id' }, 400);

        const r = await adapter.deleteNewsletter(newsletterId);
        if (!r.ok) return providerError(r, 'Nie udalo sie usunac newslettera u dostawcy', 'delete_newsletter');

        await serviceAudit(adminClient, callerId, 'newsletter.delete', 'newsletter', null, {
          provider,
          provider_newsletter_id: newsletterId,
        });

        return json({ ok: true }, 200);
      }

      case 'sync_contact': {
        const contactId = payload.contact_id;
        if (typeof contactId !== 'string' || !UUID_RE.test(contactId)) {
          return json({ error: 'Brak lub nieprawidlowy contact_id' }, 400);
        }
        const listId = adapter.pickContactList(payload.list_id);
        if (!listId) {
          return json({ error: 'Brak lub nieprawidlowa lista mailingowa (skonfiguruj domyślną listę w Integracje → Newsletter)' }, 400);
        }

        // RODO: nie ufaj emailowi/zgodzie z klienta. Odczytaj kontakt z bazy klientem
        // wywolujacego (RLS: data_scope) i wysylaj do dostawcy TYLKO gdy newsletter_consent = true.
        const { data: dbContact, error: contactErr } = await callerClient
          .from('contacts')
          .select('email, first_name, last_name, newsletter_consent, gr_contact_id')
          .eq('id', contactId)
          .maybeSingle();

        if (contactErr) console.error('contact read error (sync)', errorSummary(contactErr));
        if (contactErr || !dbContact) return json({ error: 'Nie znaleziono kontaktu' }, 404);
        if (dbContact.newsletter_consent !== true) {
          return json({ error: 'Kontakt nie wyrazil zgody na newsletter', code: 'NO_CONSENT' }, 409);
        }

        const email = typeof dbContact.email === 'string' ? dbContact.email.trim() : '';
        if (!email) return json({ error: 'Kontakt nie ma adresu email' }, 400);
        if (email.length > 254 || !EMAIL_RE.test(email)) {
          return json({ error: 'Niepoprawny adres email kontaktu' }, 400);
        }
        const contact: ContactData = {
          email,
          firstName: typeof dbContact.first_name === 'string' ? dbContact.first_name.trim() : '',
          lastName: typeof dbContact.last_name === 'string' ? dbContact.last_name.trim() : '',
          storedProviderId: typeof dbContact.gr_contact_id === 'string' ? dbContact.gr_contact_id : null,
        };

        const r = await adapter.syncContact(contact, listId);
        if (!r.ok) return providerError(r, 'Nie udalo sie dodac kontaktu u dostawcy newslettera', 'sync_contact');

        // Zapisz gr_contact_id w bazie (service_role - po udanym odczycie przez RLS)
        if (adapter.storesContactId && r.value.providerContactId) {
          const { error: updateErr } = await adminClient
            .from('contacts')
            .update({ gr_contact_id: r.value.providerContactId })
            .eq('id', contactId);
          if (updateErr) console.error('gr_contact_id update error (sync)', errorSummary(updateErr));
        }

        await serviceAudit(adminClient, callerId, 'contact.newsletter_sync', 'contact', contactId, {
          provider,
          provider_contact_id: r.value.providerContactId,
          email,
          list_id: r.value.listId,
        });

        return json({ ok: true }, 200);
      }

      case 'unsync_contact': {
        const contactId = payload.contact_id;
        if (typeof contactId !== 'string' || !UUID_RE.test(contactId)) {
          return json({ error: 'Brak lub nieprawidlowy contact_id' }, 400);
        }
        const listId = adapter.pickContactList(payload.list_id);

        // Kontakt czytany przez RLS wywolujacego - brak dostepu = brak operacji. Email z payloadu
        // jest ignorowany: pozwalalby usunac u dostawcy dowolnego subskrybenta.
        const { data: dbContact, error: contactErr } = await callerClient
          .from('contacts')
          .select('email, gr_contact_id')
          .eq('id', contactId)
          .maybeSingle();
        if (contactErr) console.error('contact read error (unsync)', errorSummary(contactErr));
        if (contactErr || !dbContact) return json({ error: 'Nie znaleziono kontaktu' }, 404);

        const email = typeof dbContact.email === 'string' ? dbContact.email.trim() : '';
        let removed = false;
        let providerContactId: string | null = null;
        if (email.length <= 254 && EMAIL_RE.test(email)) {
          const r = await adapter.unsyncContact(
            {
              email,
              firstName: '',
              lastName: '',
              storedProviderId: typeof dbContact.gr_contact_id === 'string' ? dbContact.gr_contact_id : null,
            },
            listId,
          );
          if (!r.ok) return providerError(r, 'Nie udalo sie usunac kontaktu u dostawcy newslettera', 'unsync_contact');
          removed = r.value.removed;
          providerContactId = r.value.providerContactId;
        }

        // Wyczysc gr_contact_id w bazie (service_role - po udanym odczycie przez RLS)
        if (adapter.storesContactId) {
          const { error: clearErr } = await adminClient
            .from('contacts')
            .update({ gr_contact_id: null })
            .eq('id', contactId);
          if (clearErr) console.error('gr_contact_id clear error (unsync)', errorSummary(clearErr));
        }

        if (!removed) return json({ ok: true, skipped: 'Kontakt nie był zapisany u dostawcy newslettera' }, 200);

        await serviceAudit(adminClient, callerId, 'contact.newsletter_unsync', 'contact', contactId, {
          provider,
          provider_contact_id: providerContactId,
        });

        return json({ ok: true }, 200);
      }

      default:
        return json({ error: 'Nieznana akcja' }, 400);
    }
  } catch (err) {
    console.error('newsletter-proxy error', errorSummary(err));
    return json({ error: 'Wystapil nieoczekiwany blad' }, 500);
  }
});
