-- compat-n-1: contract
-- contract-after: v0.1.5
-- Koniec kolumny newsletter_issues.gr_newsletter_id (expand: 20261206100000_integration_providers.sql).
--
-- Od wydania z wyborem dostawcy newslettera (newsletter-proxy) identyfikator wysyłki leży w
-- provider + provider_newsletter_id; gr_newsletter_id zapisywała tylko getresponse-proxy z wydań
-- wcześniejszych. Migracja czeka tutaj, aż wydanie z newsletter-proxy stanie się N-1. Wtedy
-- skopiuj ją do supabase/migrations/ jako <bieżący timestamp>_drop_gr_newsletter_id.sql (bez zmiany
-- treści, contract-after = pierwsze wydanie z newsletter-proxy) i usuń stąd.

update public.newsletter_issues
   set provider = 'getresponse', provider_newsletter_id = gr_newsletter_id
 where gr_newsletter_id is not null
   and provider_newsletter_id is null;

create or replace function public.newsletter_issues_guard_publish()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      if new.status is distinct from 'draft' or new.sent_at is not null
         or new.provider is not null or new.provider_newsletter_id is not null then
        raise exception 'Nowe wydanie newslettera musi byc szkicem' using errcode = '42501';
      end if;
      -- Adres /n/<slug> zawsze losowy, nie wybierany przez klienta.
      new.slug := translate(encode(extensions.gen_random_bytes(12), 'base64'), '+/', '-_');
    else
      if old.status is distinct from 'draft' then
        raise exception 'Wyslane wydanie newslettera jest niezmienne' using errcode = '42501';
      end if;
      if new.status is distinct from old.status
         or new.slug is distinct from old.slug
         or new.sent_at is distinct from old.sent_at
         or new.provider is distinct from old.provider
         or new.provider_newsletter_id is distinct from old.provider_newsletter_id then
        raise exception 'Status, adres i dane wysylki wydania ustawia tylko serwer po wysylce'
          using errcode = '42501';
      end if;
    end if;
  elsif tg_op = 'UPDATE' and new.status is distinct from old.status then
    perform public.log_audit('newsletter.issue_status', 'newsletter_issue', new.id,
      jsonb_build_object('from', old.status, 'to', new.status, 'slug', new.slug,
        'provider', new.provider, 'provider_newsletter_id', new.provider_newsletter_id,
        'subject', new.subject));
  end if;
  return new;
end;
$$;

drop index if exists public.newsletter_issues_gr_idx;
alter table public.newsletter_issues drop column if exists gr_newsletter_id;
