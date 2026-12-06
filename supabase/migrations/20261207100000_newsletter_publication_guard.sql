-- compat-n-1: safe
-- Legatto (A6, A8): publikację wersji online newslettera zgłasza i wycofuje tylko zarządzający
-- newsletterem; odrzucony przez strażnika szkic nie blokuje kolejnych publikacji strony.
--
-- 1. request_newsletter_publication: dodatkowo can_manage_newsletters() (Poseł, Administrator
--    albo opiekun obszaru Newsletter). Wcześniej każdy writer mógł zamrozić cudzy szkic
--    i wystawić go na stronie posła. Wysyłka (newsletter-proxy) ma ten sam predykat.
-- 2. withdraw_newsletter_publication: zarządzający cofa zgłoszenie szkicu, którego strona
--    jeszcze nie opublikowała (status 'draft', web_published_at null). Szkic wraca do edycji
--    i znika z migawki strony.
-- 3. service_site_reject_newsletter: to samo wycofanie po slugu dla publishera, gdy treść
--    szkicu nie przechodzi strażnika zero-adres (site/guard.ts). Wynik true = wiersz zmieniony.
--    Wydań wysłanych ani opublikowanych nie zmienia.
-- Zmiana addytywna: nowe funkcje, ta sama sygnatura request_newsletter_publication.
-- Interfejs N-1 woła zgłoszenie tylko w przepływie wysyłki (zarządzający), więc działa dalej.

create or replace function public.request_newsletter_publication(p_issue_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_issue public.newsletter_issues;
  v_id uuid;
begin
  if not (public.is_writer() and public.is_aal2()) then
    raise exception 'Brak uprawnień' using errcode = '42501';
  end if;
  if not public.can_manage_newsletters() then
    raise exception 'Publikację wersji online zgłasza Poseł, Administrator albo opiekun obszaru Newsletter'
      using errcode = '42501';
  end if;
  if public.public_site_url() = '' then
    raise exception 'Brak adresu strony posła (Ustawienia: public_site_url)' using errcode = '22023';
  end if;
  select * into v_issue from public.newsletter_issues where id = p_issue_id for update;
  if not found then
    raise exception 'Nie znaleziono wydania' using errcode = 'P0002';
  end if;
  if v_issue.status <> 'draft' then
    raise exception 'Wydanie zostało już wysłane' using errcode = '22023';
  end if;
  if v_issue.web_publish_requested_at is null then
    update public.newsletter_issues set web_publish_requested_at = now() where id = p_issue_id;
  end if;
  if v_issue.web_published_at is not null then
    -- Już opublikowane: zwracamy ostatni udany job (klient od razu może wysyłać).
    select j.id into v_id from public.site_publish_jobs j where j.status = 'ok'
     order by j.finished_at desc limit 1;
    return v_id;
  end if;
  v_id := public.enqueue_site_publish('newsletter', auth.uid());
  perform public.log_audit('newsletter.publish_request', 'newsletter_issue', p_issue_id,
    jsonb_build_object('job_id', v_id));
  return v_id;
end;
$$;

revoke all on function public.request_newsletter_publication(uuid) from public, anon;
grant execute on function public.request_newsletter_publication(uuid) to authenticated;

create or replace function public.withdraw_newsletter_publication(p_issue_id uuid)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_issue public.newsletter_issues;
begin
  if not (public.is_writer() and public.is_aal2() and public.can_manage_newsletters()) then
    raise exception 'Zgłoszenie publikacji wycofuje Poseł, Administrator albo opiekun obszaru Newsletter'
      using errcode = '42501';
  end if;
  select * into v_issue from public.newsletter_issues where id = p_issue_id for update;
  if not found then
    raise exception 'Nie znaleziono wydania' using errcode = 'P0002';
  end if;
  if v_issue.status <> 'draft' or v_issue.web_published_at is not null then
    raise exception 'Wydanie jest już opublikowane albo wysłane' using errcode = '22023';
  end if;
  if v_issue.web_publish_requested_at is null then
    return;
  end if;
  update public.newsletter_issues set web_publish_requested_at = null where id = p_issue_id;
  perform public.log_audit('newsletter.publish_withdrawn', 'newsletter_issue', p_issue_id, '{}'::jsonb);
end;
$$;

comment on function public.withdraw_newsletter_publication(uuid) is
  'Cofa zgłoszenie publikacji nieopublikowanego szkicu newslettera (zarządzający, aal2).';

revoke all on function public.withdraw_newsletter_publication(uuid) from public, anon;
grant execute on function public.withdraw_newsletter_publication(uuid) to authenticated;

create or replace function public.service_site_reject_newsletter(p_slug text, p_reason text)
returns boolean
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_id uuid;
begin
  if p_reason is null or p_reason !~ '^[a-z0-9_.:-]{1,64}$' then
    raise exception 'p_reason: ^[a-z0-9_.:-]{1,64}$' using errcode = '22023';
  end if;
  update public.newsletter_issues
     set web_publish_requested_at = null
   where slug = p_slug
     and status = 'draft'
     and web_published_at is null
     and web_publish_requested_at is not null
  returning id into v_id;
  if v_id is null then
    return false;
  end if;
  perform public.service_log_audit(null, 'newsletter.publish_rejected', 'newsletter_issue', v_id,
    jsonb_build_object('reason', p_reason));
  return true;
end;
$$;

comment on function public.service_site_reject_newsletter(text, text) is
  'Publisher: cofa zgłoszenie szkicu newslettera odrzuconego przez strażnika strony. Tylko service_role i legatto_publisher.';

revoke all on function public.service_site_reject_newsletter(text, text) from public, anon, authenticated;
grant execute on function public.service_site_reject_newsletter(text, text) to service_role, legatto_publisher;
