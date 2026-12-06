-- compat-n-1: safe
-- Legatto (A6, A8): szkic newslettera odrzucony przez strażnika podczas budowania strony nie
-- blokuje kolejnych publikacji; wycofanie zgłoszenia w trakcie joba nie zostawia szkicu na stronie.
--
-- 1. service_site_publisher_finish: przy p_status = 'failed' z kodem strażnika zero-adres
--    ('zero_address', 'zero_address_app' - legatto-node, `site.mjs build --deny-host` i reguły
--    publishera) cofa zgłoszenia nieopublikowanych szkiców zgłoszonych przed startem joba.
--    Strażnik w `site.mjs snapshot` nie zna hostów z --deny-host ani reguł publishera, więc taki
--    szkic zostawałby w każdej kolejnej migawce i każdy job kończyłby się tym samym błędem.
--    Skutek uboczny: odrzucenie z powodu innej treści (np. wpisu bloga) też cofa oczekujące
--    zgłoszenia; i tak nie mogły się opublikować, zarządzający zgłasza ponownie.
--    Liczba cofniętych zgłoszeń trafia do audytu joba (`newsletters_released`).
-- 2. withdraw_newsletter_publication: gdy job jest w toku, jego migawka mogła już zawierać
--    wycofany szkic i wdroży go pod /n/<slug>. Dokładamy job (enqueue_site_publish dołącza do
--    oczekującego), który po nim zbuduje stronę bez szkicu. Job w audycie (`job_id`).
-- Zmiana zgodna z N-1: te same sygnatury i uprawnienia, publisher N-1 już zgłasza te kody błędu.

create or replace function public.service_site_publisher_finish(
  p_job_id uuid,
  p_status text,
  p_deployment_id text default null,
  p_error text default null
)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_job public.site_publish_jobs;
  v_published integer := 0;
  v_released integer := 0;
begin
  if p_status not in ('ok', 'failed') then
    raise exception 'p_status: ok|failed' using errcode = '22023';
  end if;
  select * into v_job from public.site_publish_jobs where id = p_job_id for update;
  if not found or v_job.status <> 'running' then
    raise exception 'Job nie jest w toku' using errcode = '22023';
  end if;

  update public.site_publish_jobs
     set status = p_status, finished_at = now(), deployment_id = p_deployment_id,
         error = case when p_status = 'failed' then coalesce(p_error, 'failed') end
   where id = p_job_id;

  if p_status = 'ok' then
    -- Migawka powstała po started_at, więc zawiera wydania zgłoszone przed nim.
    update public.newsletter_issues
       set web_published_at = now()
     where web_publish_requested_at is not null
       and web_publish_requested_at <= v_job.started_at
       and web_published_at is null;
    get diagnostics v_published = row_count;
  elsif p_error in ('zero_address', 'zero_address_app') then
    -- Strażnik odrzucił treść migawki: szkice z tej migawki wracają do edycji.
    update public.newsletter_issues
       set web_publish_requested_at = null
     where status = 'draft'
       and web_published_at is null
       and web_publish_requested_at is not null
       and web_publish_requested_at <= v_job.started_at;
    get diagnostics v_released = row_count;
  end if;

  perform public.service_log_audit(null, 'site.publish_' || p_status, 'site_publish_job', p_job_id,
    jsonb_build_object('reason', v_job.reason, 'deployment_id', p_deployment_id, 'error', p_error,
                       'newsletters_published', v_published, 'newsletters_released', v_released));
end;
$$;

revoke all on function public.service_site_publisher_finish(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.service_site_publisher_finish(uuid, text, text, text) to service_role, legatto_publisher;

create or replace function public.withdraw_newsletter_publication(p_issue_id uuid)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_issue public.newsletter_issues;
  v_job uuid;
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
  -- Job w toku mógł już zrobić migawkę ze szkicem: następny job zastąpi wdrożoną stronę.
  if exists (select 1 from public.site_publish_jobs where status = 'running') then
    v_job := public.enqueue_site_publish('newsletter', auth.uid());
  end if;
  perform public.log_audit('newsletter.publish_withdrawn', 'newsletter_issue', p_issue_id,
    case when v_job is null then '{}'::jsonb else jsonb_build_object('job_id', v_job) end);
end;
$$;

comment on function public.withdraw_newsletter_publication(uuid) is
  'Cofa zgłoszenie publikacji nieopublikowanego szkicu newslettera (zarządzający, aal2); przy jobie w toku dokłada job.';

revoke all on function public.withdraw_newsletter_publication(uuid) from public, anon;
grant execute on function public.withdraw_newsletter_publication(uuid) to authenticated;
