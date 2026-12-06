-- compat-n-1: expand
-- Wybór dostawcy integracji AI i newslettera w panelu (Integracje → AI, Integracje → Newsletter).
--
-- 1. Sekrety: nowe klucze API mistral_api_key (AI) i newsletter_resend_api_key (newsletter przez
--    Resend; osobny od resend_api_key powiadomień, bo broadcasty i kontakty wymagają klucza
--    full access). Allow-lista kluczy w jednym miejscu: secret_setting_keys() (ta sama lista co
--    SECRET_SETTING_KEYS w src/lib/integration-providers.ts). Czytają ją secret_vault_name,
--    set_secret_setting, get_secret_settings_status, CHECK app_settings_no_plaintext_secrets,
--    restrykcyjna polityka app_settings_no_secret_keys i audyt app_settings.
-- 2. Wybór dostawcy: app_settings.ai_provider ('anthropic' | 'mistral') i
--    app_settings.newsletter_provider ('getresponse' | 'resend'), jsonb string. Brak wiersza =
--    anthropic / getresponse (instancje sprzed wyboru). Zapis jak inne ustawienia Posła (RLS).
-- 3. newsletter_issues: provider + provider_newsletter_id obok gr_newsletter_id (expand).
--    Nowy kod zapisuje tylko nowe kolumny; N-1 (getresponse-proxy) nadal zapisuje gr_newsletter_id.
--    Usunięcie gr_newsletter_id: supabase/migrations-contract/drop_gr_newsletter_id.sql.

-- ============================================================================
-- 1. Allow-lista kluczy API
-- ============================================================================

create or replace function public.secret_setting_keys()
returns text[]
language sql
immutable
set search_path = public, pg_temp
as $$
  select array[
    'anthropic_api_key',
    'mistral_api_key',
    'getresponse_api_key',
    'newsletter_resend_api_key',
    'resend_api_key'
  ]::text[];
$$;

revoke all on function public.secret_setting_keys() from public, anon;
grant execute on function public.secret_setting_keys() to authenticated, service_role;

create or replace function public.secret_vault_name(p_key text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when p_key = any (public.secret_setting_keys()) then 'app_settings:' || p_key
    when p_key = 'vapid_private_key' then 'notifications:vapid_private_key'
  end;
$$;

revoke all on function public.secret_vault_name(text) from public, anon, authenticated;

create or replace function public.set_secret_setting(p_key text, p_value text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
set row_security = off
as $$
declare
  v_user_id uuid := auth.uid();
  v_value text := btrim(p_value);
  v_name text;
  v_secret_id uuid;
  v_old text;
begin
  if v_user_id is null then
    raise exception 'Unauthorized' using errcode = '42501';
  end if;
  if not public.is_posel() then
    raise exception 'Brak uprawnien (wymagana rola: posel)' using errcode = '42501';
  end if;
  if not public.is_aal2() then
    raise exception 'Wymagana sesja z 2FA (aal2)' using errcode = '42501';
  end if;

  if p_key is null or not (p_key = any (public.secret_setting_keys())) then
    raise exception 'Niedozwolony klucz ustawienia' using errcode = '22023';
  end if;

  v_name := public.secret_vault_name(p_key);
  -- Równoległy pierwszy zapis tego samego klucza nie może trafić na unikalną nazwę w Vault.
  perform pg_advisory_xact_lock(hashtext(v_name));
  select d.id, d.decrypted_secret into v_secret_id, v_old
    from vault.decrypted_secrets d
   where d.name = v_name;

  if v_value is null or v_value = '' then
    if v_secret_id is not null then
      delete from vault.secrets where id = v_secret_id;
      perform public.log_audit('setting.delete', 'setting', null,
        jsonb_build_object('key', p_key, 'redacted', true));
    end if;
    return;
  end if;

  if length(v_value) > 1000 then
    raise exception 'Wartosc klucza jest za dluga (max 1000 znakow)' using errcode = '22023';
  end if;

  if v_secret_id is null then
    perform vault.create_secret(v_value, v_name, 'Klucz API instancji (set_secret_setting)');
    perform public.log_audit('setting.create', 'setting', null,
      jsonb_build_object('key', p_key, 'redacted', true, 'configured', true));
  else
    perform vault.update_secret(v_secret_id, v_value);
    perform public.log_audit('setting.update', 'setting', null,
      jsonb_build_object('key', p_key, 'redacted', true,
        'changed', v_old is distinct from v_value, 'configured', true));
  end if;
end;
$$;

revoke all on function public.set_secret_setting(text, text) from public, anon;
grant execute on function public.set_secret_setting(text, text) to authenticated;

create or replace function public.get_secret_settings_status()
returns table (key text, configured boolean, hint text)
language plpgsql
stable
security definer
set search_path = public, pg_temp
set row_security = off
as $$
begin
  if auth.uid() is null then
    raise exception 'Unauthorized' using errcode = '42501';
  end if;
  if not public.is_posel() then
    raise exception 'Brak uprawnien (wymagana rola: posel)' using errcode = '42501';
  end if;
  if not public.is_aal2() then
    raise exception 'Wymagana sesja z 2FA (aal2)' using errcode = '42501';
  end if;

  return query
  select
    k.setting_key,
    v.secret_value is not null,
    case when v.secret_value is not null then '••••' || right(v.secret_value, 4) end
  from unnest(public.secret_setting_keys()) as k(setting_key)
  left join lateral (
    select nullif(btrim(d.decrypted_secret), '') as secret_value
      from vault.decrypted_secrets d
     where d.name = public.secret_vault_name(k.setting_key)
  ) v on true
  order by k.setting_key;
end;
$$;

revoke all on function public.get_secret_settings_status() from public, anon;
grant execute on function public.get_secret_settings_status() to authenticated;

-- Nowe klucze też nie mogą trafić do app_settings jawnym tekstem (dla żadnej roli).
alter table public.app_settings drop constraint if exists app_settings_no_plaintext_secrets;
alter table public.app_settings
  add constraint app_settings_no_plaintext_secrets
  check (not (key = any (public.secret_setting_keys())));

drop policy if exists app_settings_no_secret_keys on public.app_settings;
create policy app_settings_no_secret_keys on public.app_settings
  as restrictive
  for all
  to authenticated
  using (not (key = any (public.secret_setting_keys())))
  with check (not (key = any (public.secret_setting_keys())));

create or replace function public.app_settings_audit_trigger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_secret_keys constant text[] := public.secret_setting_keys();
begin
  if tg_op = 'INSERT' then
    if new.key = any (v_secret_keys) then
      perform public.log_audit('setting.create', 'setting', null,
        jsonb_build_object('key', new.key, 'redacted', true,
          'configured', coalesce(btrim(new.value #>> '{}'), '') <> ''));
    else
      perform public.log_audit('setting.create', 'setting', null,
        jsonb_build_object('key', new.key, 'value', new.value));
    end if;
    return new;
  elsif tg_op = 'UPDATE' then
    if new.key = any (v_secret_keys) or old.key = any (v_secret_keys) then
      perform public.log_audit('setting.update', 'setting', null,
        jsonb_build_object('key', new.key, 'redacted', true,
          'changed', old.value is distinct from new.value,
          'configured', coalesce(btrim(new.value #>> '{}'), '') <> ''));
    else
      perform public.log_audit('setting.update', 'setting', null,
        jsonb_build_object('key', new.key, 'old_value', old.value, 'new_value', new.value));
    end if;
    return new;
  elsif tg_op = 'DELETE' then
    if old.key = any (v_secret_keys) then
      perform public.log_audit('setting.delete', 'setting', null,
        jsonb_build_object('key', old.key, 'redacted', true));
    else
      perform public.log_audit('setting.delete', 'setting', null,
        jsonb_build_object('key', old.key, 'value', old.value));
    end if;
    return old;
  end if;
  return null;
end;
$$;

revoke all on function public.app_settings_audit_trigger() from public, anon, authenticated;

-- ============================================================================
-- 2. Wybór dostawcy (app_settings.ai_provider / newsletter_provider)
-- ============================================================================

alter table public.app_settings drop constraint if exists app_settings_provider_values;
alter table public.app_settings
  add constraint app_settings_provider_values
  check (
    (key <> 'ai_provider' or value in ('"anthropic"'::jsonb, '"mistral"'::jsonb))
    and (key <> 'newsletter_provider' or value in ('"getresponse"'::jsonb, '"resend"'::jsonb))
  );

-- ============================================================================
-- 3. newsletter_issues: dostawca wysyłki
-- ============================================================================

alter table public.newsletter_issues
  add column if not exists provider text,
  add column if not exists provider_newsletter_id text;

alter table public.newsletter_issues drop constraint if exists newsletter_issues_provider_check;
alter table public.newsletter_issues
  add constraint newsletter_issues_provider_check
  check (provider is null or provider in ('getresponse', 'resend'));

-- Wydania wysłane przed wyborem dostawcy szły przez GetResponse. Trigger strażnika przepuszcza
-- zmiany service_role (current_user = postgres w migracji), wysłane wydania zostają niezmienne
-- dla klientów.
update public.newsletter_issues
   set provider = 'getresponse', provider_newsletter_id = gr_newsletter_id
 where gr_newsletter_id is not null
   and provider_newsletter_id is null;

create index if not exists newsletter_issues_provider_idx
  on public.newsletter_issues(provider, provider_newsletter_id)
  where provider_newsletter_id is not null;

create or replace function public.newsletter_issues_guard_publish()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      if new.status is distinct from 'draft' or new.sent_at is not null
         or new.gr_newsletter_id is not null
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
         or new.gr_newsletter_id is distinct from old.gr_newsletter_id
         or new.provider is distinct from old.provider
         or new.provider_newsletter_id is distinct from old.provider_newsletter_id then
        raise exception 'Status, adres i dane wysylki wydania ustawia tylko serwer po wysylce'
          using errcode = '42501';
      end if;
    end if;
  elsif tg_op = 'UPDATE' and new.status is distinct from old.status then
    perform public.log_audit('newsletter.issue_status', 'newsletter_issue', new.id,
      jsonb_build_object('from', old.status, 'to', new.status, 'slug', new.slug,
        'provider', new.provider,
        'provider_newsletter_id', coalesce(new.provider_newsletter_id, new.gr_newsletter_id),
        'subject', new.subject));
  end if;
  return new;
end;
$$;

revoke all on function public.newsletter_issues_guard_publish() from public, anon;
grant execute on function public.newsletter_issues_guard_publish() to authenticated, service_role;
