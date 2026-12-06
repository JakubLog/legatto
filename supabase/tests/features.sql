-- Testy migracji Legatto (A5, A6, A7, A8, A12, A13) na lokalnym Postgresie Supabase.
-- Uruchamia supabase/tests/run-features.sh (świeża baza + wszystkie migracje). Każdy blok DO
-- rzuca wyjątek przy niespełnionej asercji; psql z ON_ERROR_STOP kończy się kodem ≠ 0.
\set ON_ERROR_STOP on

-- ---------------------------------------------------------------------------
-- Fixture: Poseł z sesją aal2 i zweryfikowanym MFA, Pracownik bez MFA.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, aud, role, instance_id)
values ('11111111-1111-4111-8111-111111111111', 'posel@test.local', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
       ('22222222-2222-4222-8222-222222222222', 'pracownik@test.local', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');
insert into public.profiles (id, email, full_name, role)
values ('11111111-1111-4111-8111-111111111111', 'posel@test.local', 'Jan Poseł', 'posel'),
       ('22222222-2222-4222-8222-222222222222', 'pracownik@test.local', 'Anna Pracownik', 'pracownik');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
values ('33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111111', now(), now(), 'aal2');
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at)
values ('44444444-4444-4444-8444-444444444444', '11111111-1111-4111-8111-111111111111', 't', 'totp', 'verified', now(), now());

create or replace function pg_temp.as_posel(p_surface text) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', json_build_object(
    'sub', '11111111-1111-4111-8111-111111111111', 'role', 'authenticated', 'aal', 'aal2',
    'session_id', '33333333-3333-4333-8333-333333333333')::text, true);
  perform set_config('request.headers',
    case when p_surface is null then '{}' else json_build_object('x-legatto-surface', p_surface)::text end, true);
end $$;

-- ---------------------------------------------------------------------------
-- A5: require_admin_surface
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_posel('admin');
do $$ begin perform public.require_admin_surface(); end $$;
select pg_temp.as_posel(null);
do $$ begin perform public.require_admin_surface(); end $$;  -- brak nagłówka, brak wymuszania: OK
select pg_temp.as_posel('crm');
do $$
begin
  perform public.require_admin_surface();
  raise exception 'FAIL: crm przeszło require_admin_surface';
exception when insufficient_privilege then null;
end $$;
select set_config('legatto.surface_enforce', 'on', true);
select pg_temp.as_posel(null);
do $$
begin
  perform public.require_admin_surface();
  raise exception 'FAIL: brak nagłówka przy wymuszaniu przeszedł';
exception when insufficient_privilege then null;
end $$;
rollback;

-- ---------------------------------------------------------------------------
-- A13: eksport tylko na admin, bez sekretów, z audytem
-- ---------------------------------------------------------------------------
begin;
insert into public.app_settings (key, value) values ('test_api_key', '"tajne"') on conflict (key) do update set value = excluded.value;
select pg_temp.as_posel('admin');
do $$
declare
  v jsonb;
begin
  v := public.export_office_data('profiles', 0, 10);
  if jsonb_array_length(v) < 2 then raise exception 'FAIL: eksport profiles %', v; end if;
  v := public.export_office_data('app_settings', 0, 1000);
  if exists (select 1 from jsonb_array_elements(v) r where r ->> 'key' = 'test_api_key') then
    raise exception 'FAIL: sekret w eksporcie app_settings';
  end if;
  perform public.export_log('started', '{}'::jsonb);
  begin
    perform public.export_office_data('mcp_tokens', 0, 10);
    raise exception 'FAIL: tabela spoza listy';
  exception when invalid_parameter_value then null;
  end;
end $$;
select pg_temp.as_posel('crm');
do $$
begin
  perform public.export_office_data('cases', 0, 10);
  raise exception 'FAIL: eksport z crm';
exception when insufficient_privilege then null;
end $$;
reset role;
do $$
begin
  if not exists (select 1 from public.audit_log where action = 'data.export_started'
                   and metadata ->> 'surface' = 'admin') then
    raise exception 'FAIL: brak audytu eksportu';
  end if;
end $$;
rollback;

-- ---------------------------------------------------------------------------
-- A12: posts (RLS Poseł+aal2, audyt, published_at)
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_posel('crm');
insert into public.posts (slug, title, body_md, status) values ('pierwszy-wpis', 'Pierwszy wpis', '# Witam', 'published');
do $$
begin
  if (select published_at from public.posts where slug = 'pierwszy-wpis') is null then
    raise exception 'FAIL: published_at nie ustawione';
  end if;
  if (select author_id from public.posts where slug = 'pierwszy-wpis') <> '11111111-1111-4111-8111-111111111111' then
    raise exception 'FAIL: author_id';
  end if;
end $$;
-- Pracownik: brak dostępu (RLS)
select set_config('request.jwt.claims', json_build_object('sub', '22222222-2222-4222-8222-222222222222',
  'role', 'authenticated', 'aal', 'aal1')::text, true);
do $$
begin
  if exists (select 1 from public.posts) then raise exception 'FAIL: pracownik widzi posts'; end if;
end $$;
reset role;
do $$
begin
  if not exists (select 1 from public.audit_log where action = 'post.create') then
    raise exception 'FAIL: brak audytu post.create';
  end if;
end $$;
rollback;

-- ---------------------------------------------------------------------------
-- A6/A8: publikacja strony, migawka, newsletter po publikacji
-- ---------------------------------------------------------------------------
begin;
update public.app_settings set value = '"https://jan-kowalski.pl"' where key = 'public_site_url';
do $$
begin
  begin
    update public.app_settings set value = '"http://zly.pl/sciezka"' where key = 'public_site_url';
    raise exception 'FAIL: niepoprawny public_site_url przyjęty';
  exception when invalid_parameter_value then null;
  end;
end $$;
insert into public.newsletter_issues (id, subject, template, html_web)
values ('55555555-5555-4555-8555-555555555555', 'Newsletter testowy', '{}',
        '<img src="https://jan-kowalski.pl/n/a/' || repeat('a', 64) || '.png">');
insert into storage.objects (bucket_id, name, metadata)
values ('newsletter-assets', '11111111-1111-4111-8111-111111111111/' || repeat('a', 64) || '.png', '{"size": 10}');
insert into public.posts (slug, title, status) values ('wpis', 'Wpis', 'published');
select pg_temp.as_posel('crm');
select public.request_newsletter_publication('55555555-5555-4555-8555-555555555555') as job \gset
do $$
begin
  update public.newsletter_issues set subject = 'zmiana' where id = '55555555-5555-4555-8555-555555555555';
  raise exception 'FAIL: zgłoszone wydanie da się edytować';
exception when insufficient_privilege then null;
end $$;
reset role;
set role legatto_publisher;
do $$
declare
  v_job uuid;
  v_snap jsonb;
begin
  select job_id into v_job from public.service_site_publisher_claim();
  if v_job is null then raise exception 'FAIL: claim nie zwrócił joba'; end if;
  v_snap := public.service_site_snapshot();
  if v_snap ->> 'schema_version' <> '1' or v_snap ->> 'public_site_url' <> 'https://jan-kowalski.pl' then
    raise exception 'FAIL: migawka %', v_snap - 'dictionaries';
  end if;
  if jsonb_array_length(v_snap -> 'newsletters') <> 1 or jsonb_array_length(v_snap -> 'newsletter_assets') <> 1
     or jsonb_array_length(v_snap -> 'posts') <> 1 then
    raise exception 'FAIL: newsletter/zasoby/posty w migawce';
  end if;
  perform public.service_site_publisher_finish(v_job, 'ok', 'dep-123', null);
  begin
    perform count(*) from public.cases;
    raise exception 'FAIL: publisher czyta cases';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
do $$
begin
  if (select web_published_at from public.newsletter_issues where id = '55555555-5555-4555-8555-555555555555') is null then
    raise exception 'FAIL: web_published_at nie ustawione po publikacji';
  end if;
end $$;
rollback;

-- ---------------------------------------------------------------------------
-- A6/A8: zgłoszenie publikacji newslettera tylko przez zarządzającego, wycofanie
-- zgłoszenia szkicu (panel i publisher), szkic wycofany znika z migawki
-- ---------------------------------------------------------------------------
begin;
update public.app_settings set value = '"https://jan-kowalski.pl"' where key = 'public_site_url';
-- Pracownik z 2FA (nie zarządza newsletterem) i opiekun obszaru Newsletter z 2FA.
insert into auth.users (id, email, aud, role, instance_id)
values ('66666666-6666-4666-8666-666666666666', 'pracownik2@test.local', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000'),
       ('77777777-7777-4777-8777-777777777777', 'opiekun@test.local', 'authenticated', 'authenticated', '00000000-0000-0000-0000-000000000000');
insert into public.profiles (id, email, full_name, role)
values ('66666666-6666-4666-8666-666666666666', 'pracownik2@test.local', 'Ewa Pracownik', 'pracownik'),
       ('77777777-7777-4777-8777-777777777777', 'opiekun@test.local', 'Olga Opiekun', 'pracownik');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
values ('66666666-0000-4000-8000-000000000001', '66666666-6666-4666-8666-666666666666', now(), now(), 'aal2'),
       ('77777777-0000-4000-8000-000000000001', '77777777-7777-4777-8777-777777777777', now(), now(), 'aal2');
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at)
values ('66666666-0000-4000-8000-000000000002', '66666666-6666-4666-8666-666666666666', 't', 'totp', 'verified', now(), now()),
       ('77777777-0000-4000-8000-000000000002', '77777777-7777-4777-8777-777777777777', 't', 'totp', 'verified', now(), now());
insert into public.module_owners (module, user_id, position)
values ('newsletter', '77777777-7777-4777-8777-777777777777', 1);
insert into public.newsletter_issues (id, subject, template, html_web, created_by)
values ('88888888-8888-4888-8888-888888888881', 'Szkic posła', '{}', '<p>supabase</p>', '11111111-1111-4111-8111-111111111111'),
       ('88888888-8888-4888-8888-888888888882', 'Własny szkic pracownika', '{}', '<p>tekst</p>', '66666666-6666-4666-8666-666666666666'),
       ('88888888-8888-4888-8888-888888888883', 'Szkic opiekuna', '{}', '<p>eyJ</p>', '77777777-7777-4777-8777-777777777777');

create or replace function pg_temp.as_user(p_user uuid, p_session uuid) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', json_build_object(
    'sub', p_user, 'role', 'authenticated', 'aal', 'aal2', 'session_id', p_session)::text, true);
  perform set_config('request.headers', '{}', true);
end $$;

-- Pracownik spoza opiekunów: ani cudzego, ani własnego szkicu nie zgłosi.
select pg_temp.as_user('66666666-6666-4666-8666-666666666666', '66666666-0000-4000-8000-000000000001');
do $$
begin
  begin
    perform public.request_newsletter_publication('88888888-8888-4888-8888-888888888881');
    raise exception 'FAIL: pracownik zgłosił cudzy szkic do publikacji';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.request_newsletter_publication('88888888-8888-4888-8888-888888888882');
    raise exception 'FAIL: pracownik zgłosił własny szkic do publikacji';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
do $$
begin
  if exists (select 1 from public.newsletter_issues
              where id in ('88888888-8888-4888-8888-888888888881', '88888888-8888-4888-8888-888888888882')
                and web_publish_requested_at is not null) then
    raise exception 'FAIL: odrzucone zgłoszenie zmieniło wydanie';
  end if;
end $$;

-- Opiekun obszaru Newsletter i Poseł zgłaszają.
select pg_temp.as_user('77777777-7777-4777-8777-777777777777', '77777777-0000-4000-8000-000000000001');
select public.request_newsletter_publication('88888888-8888-4888-8888-888888888881') is not null as ok \gset
select public.request_newsletter_publication('88888888-8888-4888-8888-888888888883') is not null as ok \gset
select pg_temp.as_posel(null);
select public.request_newsletter_publication('88888888-8888-4888-8888-888888888882') is not null as ok \gset

-- Wycofanie zgłoszenia: pracownik spoza opiekunów nie może, opiekun może.
select pg_temp.as_user('66666666-6666-4666-8666-666666666666', '66666666-0000-4000-8000-000000000001');
do $$
begin
  perform public.withdraw_newsletter_publication('88888888-8888-4888-8888-888888888882');
  raise exception 'FAIL: pracownik wycofał zgłoszenie publikacji';
exception when insufficient_privilege then null;
end $$;
select pg_temp.as_user('77777777-7777-4777-8777-777777777777', '77777777-0000-4000-8000-000000000001');
do $$
begin
  perform public.withdraw_newsletter_publication('88888888-8888-4888-8888-888888888881');
  begin
    perform public.service_site_reject_newsletter('x', 'zero_address');
    raise exception 'FAIL: authenticated wywołał service_site_reject_newsletter';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
do $$
begin
  if (select web_publish_requested_at from public.newsletter_issues
       where id = '88888888-8888-4888-8888-888888888881') is not null then
    raise exception 'FAIL: wycofanie nie wyczyściło zgłoszenia';
  end if;
  if not exists (select 1 from public.audit_log where action = 'newsletter.publish_withdrawn'
                   and entity_id = '88888888-8888-4888-8888-888888888881') then
    raise exception 'FAIL: brak audytu newsletter.publish_withdrawn';
  end if;
end $$;

-- Publisher odrzuca szkic po slugu; wydanie znika z migawki. Opublikowanego nie wycofa nikt.
select slug as rejected_slug from public.newsletter_issues where id = '88888888-8888-4888-8888-888888888883' \gset
select set_config('test.slug', :'rejected_slug', true);
set role legatto_publisher;
do $$
declare
  v_snap jsonb;
begin
  v_snap := public.service_site_snapshot();
  if (select count(*) from jsonb_array_elements(v_snap -> 'newsletters')) <> 2 then
    raise exception 'FAIL: migawka przed odrzuceniem %', v_snap -> 'newsletters';
  end if;
  begin
    perform public.service_site_reject_newsletter(current_setting('test.slug'), 'Zła Reguła');
    raise exception 'FAIL: niepoprawny powód odrzucenia przyjęty';
  exception when invalid_parameter_value then null;
  end;
end $$;
do $$
declare
  v_snap jsonb;
begin
  if not public.service_site_reject_newsletter(current_setting('test.slug'), 'zero_address_app') then
    raise exception 'FAIL: publisher nie odrzucił szkicu';
  end if;
  if public.service_site_reject_newsletter(current_setting('test.slug'), 'zero_address_app') then
    raise exception 'FAIL: drugie odrzucenie zmieniło wiersz';
  end if;
  v_snap := public.service_site_snapshot();
  if exists (select 1 from jsonb_array_elements(v_snap -> 'newsletters') n
              where n ->> 'slug' = current_setting('test.slug')) then
    raise exception 'FAIL: odrzucony szkic nadal w migawce';
  end if;
end $$;
reset role;
update public.newsletter_issues set web_published_at = now() where id = '88888888-8888-4888-8888-888888888882';
select pg_temp.as_posel(null);
do $$
begin
  perform public.withdraw_newsletter_publication('88888888-8888-4888-8888-888888888882');
  raise exception 'FAIL: wycofano opublikowane wydanie';
exception when invalid_parameter_value then null;
end $$;
reset role;
do $$
begin
  if not exists (select 1 from public.audit_log where action = 'newsletter.publish_rejected'
                   and entity_id = '88888888-8888-4888-8888-888888888883'
                   and metadata ->> 'reason' = 'zero_address_app') then
    raise exception 'FAIL: brak audytu newsletter.publish_rejected';
  end if;
end $$;
rollback;

-- ---------------------------------------------------------------------------
-- A6/A8: odrzucenie przez strażnika przy budowaniu (finish failed zero_address*) cofa
-- zgłoszenia szkiców z migawki joba; inny błąd ich nie rusza. Wycofanie zgłoszenia przy
-- jobie w toku dokłada job, który zastąpi stronę ze szkicem.
-- ---------------------------------------------------------------------------
begin;
update public.app_settings set value = '"https://jan-kowalski.pl"' where key = 'public_site_url';
insert into public.newsletter_issues (id, subject, template, html_web)
values ('99999999-9999-4999-8999-999999999991', 'Szkic z adresem portalu', '{}', '<p>portal</p>'),
       ('99999999-9999-4999-8999-999999999992', 'Drugi szkic', '{}', '<p>tekst</p>');
-- Szkic zgłoszony po starcie joba (nie było go w migawce) i szkic już opublikowany.
insert into public.newsletter_issues (id, subject, template, html_web, web_publish_requested_at, web_published_at)
values ('99999999-9999-4999-8999-999999999993', 'Zgłoszony później', '{}', '<p>później</p>', now() + interval '1 second', null),
       ('99999999-9999-4999-8999-999999999994', 'Opublikowany', '{}', '<p>online</p>', now() - interval '1 day', now() - interval '1 day');
select pg_temp.as_posel(null);
select public.request_newsletter_publication('99999999-9999-4999-8999-999999999991') is not null as ok \gset
reset role;
set role legatto_publisher;
do $$
declare
  v_job uuid;
begin
  select job_id into v_job from public.service_site_publisher_claim();
  perform public.service_site_publisher_finish(v_job, 'failed', null, 'timeout');
end $$;
reset role;
do $$
begin
  if (select web_publish_requested_at from public.newsletter_issues
       where id = '99999999-9999-4999-8999-999999999991') is null then
    raise exception 'FAIL: błąd timeout cofnął zgłoszenie szkicu';
  end if;
end $$;
select pg_temp.as_posel(null);
select public.request_newsletter_publication('99999999-9999-4999-8999-999999999992') is not null as ok \gset
reset role;
set role legatto_publisher;
do $$
declare
  v_job uuid;
begin
  select job_id into v_job from public.service_site_publisher_claim();
  perform set_config('test.job', v_job::text, true);
  perform public.service_site_publisher_finish(v_job, 'failed', null, 'zero_address');
  perform set_config('test.snap', public.service_site_snapshot()::text, true);
end $$;
reset role;
do $$
begin
  if exists (select 1 from public.newsletter_issues
              where id in ('99999999-9999-4999-8999-999999999991', '99999999-9999-4999-8999-999999999992')
                and web_publish_requested_at is not null) then
    raise exception 'FAIL: zero_address nie cofnął zgłoszeń szkiców z migawki';
  end if;
  if exists (select 1 from jsonb_array_elements(current_setting('test.snap')::jsonb -> 'newsletters') n
              join public.newsletter_issues i on i.slug = n ->> 'slug'
             where i.id in ('99999999-9999-4999-8999-999999999991', '99999999-9999-4999-8999-999999999992')) then
    raise exception 'FAIL: szkic odrzucony przez strażnika nadal w migawce';
  end if;
  if (select web_publish_requested_at from public.newsletter_issues
       where id = '99999999-9999-4999-8999-999999999993') is null then
    raise exception 'FAIL: cofnięto zgłoszenie późniejsze niż start joba';
  end if;
  if (select web_publish_requested_at from public.newsletter_issues
       where id = '99999999-9999-4999-8999-999999999994') is null then
    raise exception 'FAIL: cofnięto zgłoszenie opublikowanego wydania';
  end if;
  if not exists (select 1 from public.audit_log where action = 'site.publish_failed'
                   and entity_id = current_setting('test.job')::uuid
                   and metadata ->> 'newsletters_released' = '2') then
    raise exception 'FAIL: brak newsletters_released w audycie joba';
  end if;
end $$;

-- Wycofanie bez joba w toku nie dokłada joba; przy jobie w toku dokłada (N-D3).
select pg_temp.as_posel(null);
select public.request_newsletter_publication('99999999-9999-4999-8999-999999999991') is not null as ok \gset
select public.withdraw_newsletter_publication('99999999-9999-4999-8999-999999999991');
select public.request_newsletter_publication('99999999-9999-4999-8999-999999999991') is not null as ok \gset
reset role;
do $$
begin
  if (select count(*) from public.site_publish_jobs where status = 'queued') <> 1 then
    raise exception 'FAIL: wycofanie bez joba w toku dołożyło job';
  end if;
end $$;
set role legatto_publisher;
select job_id is not null as ok from public.service_site_publisher_claim() \gset
reset role;
select pg_temp.as_posel(null);
select public.withdraw_newsletter_publication('99999999-9999-4999-8999-999999999991');
reset role;
do $$
declare
  v_queued uuid;
begin
  select id into v_queued from public.site_publish_jobs where status = 'queued';
  if v_queued is null then
    raise exception 'FAIL: wycofanie przy jobie w toku nie dołożyło joba';
  end if;
  if not exists (select 1 from public.audit_log where action = 'newsletter.publish_withdrawn'
                   and entity_id = '99999999-9999-4999-8999-999999999991'
                   and metadata ->> 'job_id' = v_queued::text) then
    raise exception 'FAIL: brak job_id w audycie wycofania';
  end if;
end $$;
rollback;

-- ---------------------------------------------------------------------------
-- A6: anon bez get_public_* i słowników
-- ---------------------------------------------------------------------------
begin;
set local role anon;
do $$
begin
  begin
    perform public.get_public_site_content();
    raise exception 'FAIL: anon wykonuje get_public_site_content';
  exception when insufficient_privilege then null;
  end;
  begin
    perform count(*) from public.powiaty;
    raise exception 'FAIL: anon czyta powiaty';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.service_site_snapshot();
    raise exception 'FAIL: anon wykonuje service_site_snapshot';
  exception when insufficient_privilege then null;
  end;
end $$;
rollback;

-- ---------------------------------------------------------------------------
-- A7: intake.submit_public_case (rola legatto_intake)
-- ---------------------------------------------------------------------------
begin;
do $$
declare
  v_form jsonb := jsonb_build_object('reporter_name', 'Jan Testowy', 'reporter_email', 'jan@example.pl',
    'reporter_phone', null, 'powiat_id', (select g.powiat_id from public.gminy g order by g.id limit 1),
    'gmina_id', (select g.id from public.gminy g order by g.id limit 1),
    'category_id', (select c.id from public.case_categories c where c.is_system order by c.id limit 1),
    'title', 'Dziura w drodze', 'description', 'Opis dłuższy niż dwadzieścia znaków.',
    'rodo_consent', true, 'consent_newsletter', false, 'consent_contacts_db', true);
  v_base jsonb;
  r text;
begin
  perform set_config('role', 'legatto_intake', true);
  v_base := jsonb_build_object('id', '6f1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f', 'kind', 'submission', 'ref', 'abcdef01',
    'received_at', '2026-11-21T12:00:00Z', 'meta', jsonb_build_object('ip_hash', repeat('b', 64), 'ua', 'UA'));
  r := intake.submit_public_case(v_base || jsonb_build_object('form', v_form || '{"category_id": 999999}'));
  if r <> 'rejected_validation' then raise exception 'FAIL: zła kategoria -> %', r; end if;
  r := intake.submit_public_case(v_base || jsonb_build_object('form', v_form));
  if r <> 'duplicate' then raise exception 'FAIL: to samo id po odrzuceniu -> %', r; end if;
  v_base := jsonb_set(v_base, '{id}', '"7f1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f"');
  r := intake.submit_public_case(v_base || jsonb_build_object('form', v_form || '{"reporter_name": "Jan\u202eX"}'));
  if r <> 'rejected_validation' then raise exception 'FAIL: bidi -> %', r; end if;
  v_base := jsonb_set(v_base, '{id}', '"8f1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f"');
  r := intake.submit_public_case(v_base || jsonb_build_object('form', v_form, 'invalid', 'title'));
  if r <> 'rejected_validation' then raise exception 'FAIL: invalid z process -> %', r; end if;
  for i in 1..3 loop
    v_base := jsonb_set(v_base, '{id}', to_jsonb(format('9f1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5%s', i)));
    r := intake.submit_public_case(v_base || jsonb_build_object('form', v_form));
    if r <> 'inserted' then raise exception 'FAIL: zgłoszenie % -> %', i, r; end if;
  end loop;
  v_base := jsonb_set(v_base, '{id}', '"af1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f"');
  r := intake.submit_public_case(v_base || jsonb_build_object('form', v_form));
  if r <> 'rejected_ratelimit' then raise exception 'FAIL: limit godzinowy -> %', r; end if;
  begin
    perform count(*) from public.cases;
    raise exception 'FAIL: legatto_intake czyta cases';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
do $$
begin
  if (select count(*) from public.cases where source = 'public_form' and public_ref = 'abcdef01'
        and consent_contacts_db and submission_ip_hash = repeat('b', 64)) <> 3 then
    raise exception 'FAIL: sprawy z formularza';
  end if;
end $$;
rollback;

-- ---------------------------------------------------------------------------
-- Dostawcy integracji: klucze Mistral / Resend newslettera w Vault, wybór dostawcy,
-- dane wysyłki wydania tylko z serwera
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_posel(null);
select public.set_secret_setting('mistral_api_key', 'mistral-test-1234');
select public.set_secret_setting('newsletter_resend_api_key', 're_test_abcd');
do $$
begin
  if (select hint from public.get_secret_settings_status() where key = 'mistral_api_key') <> '••••1234' then
    raise exception 'FAIL: status klucza Mistral';
  end if;
  if not (select configured from public.get_secret_settings_status() where key = 'newsletter_resend_api_key') then
    raise exception 'FAIL: status klucza Resend newslettera';
  end if;
  begin
    perform public.set_secret_setting('openai_api_key', 'x');
    raise exception 'FAIL: klucz spoza allow-listy przyjęty';
  exception when invalid_parameter_value then null;
  end;
  begin
    insert into public.app_settings (key, value) values ('mistral_api_key', '"jawny"');
    raise exception 'FAIL: klucz Mistral jawnym tekstem w app_settings';
  exception when insufficient_privilege or check_violation then null;
  end;
  insert into public.app_settings (key, value) values ('ai_provider', '"mistral"')
    on conflict (key) do update set value = excluded.value;
  begin
    insert into public.app_settings (key, value) values ('newsletter_provider', '"mailchimp"')
      on conflict (key) do update set value = excluded.value;
    raise exception 'FAIL: nieznany dostawca newslettera przyjęty';
  exception when check_violation then null;
  end;
  begin
    insert into public.newsletter_issues (subject, template, html_web, provider, provider_newsletter_id)
    values ('x', '{}', '<p>x</p>', 'resend', 'abc');
    raise exception 'FAIL: klient ustawił dostawcę wysyłki';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
do $$
begin
  if (select count(*) from public.service_get_secrets(array['mistral_api_key', 'newsletter_resend_api_key'])) <> 2 then
    raise exception 'FAIL: service_get_secrets nie widzi nowych kluczy';
  end if;
end $$;
rollback;

-- ---------------------------------------------------------------------------
-- Zaufane komputery: nowe klucze tylko ECDSA P-384, klucze P-256 sprzed migracji
-- 20261207120000_trusted_devices_p384.sql działają do wygaśnięcia wiersza (≤ 30 dni).
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_posel(null);
do $$
begin
  begin
    perform public.register_trusted_device(
      jsonb_build_object('kty', 'EC', 'crv', 'P-256', 'x', repeat('A', 43), 'y', repeat('B', 43)), 'Stary', null);
    raise exception 'FAIL: zarejestrowano nowy klucz P-256';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.register_trusted_device(
      jsonb_build_object('kty', 'EC', 'crv', 'P-384', 'x', repeat('A', 43), 'y', repeat('B', 43)), 'Krótki', null);
    raise exception 'FAIL: klucz P-384 z współrzędnymi P-256 przyjęty';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.register_trusted_device(
      jsonb_build_object('kty', 'EC', 'crv', 'P-384', 'x', repeat('A', 64), 'y', repeat('B', 64), 'd', repeat('C', 64)),
      'Prywatny', null);
    raise exception 'FAIL: klucz ze składową prywatną przyjęty';
  exception when invalid_parameter_value then null;
  end;

  perform public.register_trusted_device(
    jsonb_build_object('kty', 'EC', 'crv', 'P-384', 'x', repeat('A', 64), 'y', repeat('B', 64), 'ext', true), 'Nowy', null);
end $$;
reset role;
insert into public.trusted_devices (id, user_id, public_key, label, expires_at)
values ('55555555-5555-4555-8555-555555555555', '11111111-1111-4111-8111-111111111111',
        jsonb_build_object('kty', 'EC', 'crv', 'P-256', 'x', repeat('A', 43), 'y', repeat('B', 43)), 'Stary ważny',
        now() + interval '10 days'),
       ('66666666-6666-4666-8666-666666666666', '11111111-1111-4111-8111-111111111111',
        jsonb_build_object('kty', 'EC', 'crv', 'P-256', 'x', repeat('A', 43), 'y', repeat('B', 43)), 'Stary wygasły',
        now() - interval '1 second');
do $$
declare
  v jsonb;
begin
  select td.public_key into v from public.trusted_devices td where td.label = 'Nowy';
  if v is distinct from jsonb_build_object('kty', 'EC', 'crv', 'P-384', 'x', repeat('A', 64), 'y', repeat('B', 64)) then
    raise exception 'FAIL: zapisany klucz P-384 %', v;
  end if;
  if public.service_trusted_device_challenge('55555555-5555-4555-8555-555555555555') is null then
    raise exception 'FAIL: ważny klucz P-256 sprzed migracji nie dostał wyzwania';
  end if;
  v := public.service_trusted_device_consume('55555555-5555-4555-8555-555555555555');
  if v -> 'public_key' ->> 'crv' is distinct from 'P-256' then
    raise exception 'FAIL: consume nie zwrócił klucza P-256 do weryfikacji %', v;
  end if;
  if public.service_trusted_device_challenge('66666666-6666-4666-8666-666666666666') is not null then
    raise exception 'FAIL: wygasły klucz P-256 dostał wyzwanie';
  end if;
end $$;
rollback;

select 'LEGATTO FEATURE TESTS: PASS' as result;
