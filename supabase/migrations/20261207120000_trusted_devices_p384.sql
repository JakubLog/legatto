-- compat-n-1: safe
-- Zaufane komputery: nowe klucze tylko ECDSA P-384 (podpis SHA-384) zamiast P-256.
--
-- P-256 jest na liście algorytmów wycofywanych przez NSA CNSA 2.0; P-384 to krok przejściowy do
-- hybrydy z ML-DSA, gdy WebCrypto da nieeksportowalne klucze ML-DSA (parametry po `crv` w jednym
-- miejscu: supabase/functions/device-login/verify.ts, src/lib/trustedDevice.ts).
--
-- Klucze P-256 zarejestrowane wcześniej NIE są usuwane: działają do własnego expires_at (najpóźniej
-- 30 dni od tej migracji, bo nowych wierszy P-256 nie da się już dodać, a wyzwanie i zużycie nie
-- przedłużają ważności). Przeglądarka z nowym kodem wymienia taki klucz na P-384 przy najbliższym
-- wejściu aal2 (p_replaces), więc użytkownicy nie tracą zaufania naraz. Wygasłe wiersze kasuje
-- pg_cron trusted-devices-retention.
--
-- N-1 na tym schemacie: stary klient generuje P-256 -> register_trusted_device odrzuca
-- (trusted_device_key_format), profil zostaje zapamiętany bez zaufania, logowanie hasłem działa.
-- Stara funkcja device-login nie zweryfikuje podpisu P-384 (400 bad_request) - logowanie hasłem.

create or replace function public.register_trusted_device(
  p_public_key jsonb,
  p_label text,
  p_replaces uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
set row_security = off
as $$
declare
  v_uid uuid := auth.uid();
  v_label text := left(btrim(coalesce(p_label, '')), 120);
  v_id uuid;
  v_expires timestamptz;
begin
  if v_uid is null or not public.is_authenticated_active() or not public.is_aal2() then
    raise exception 'trusted_device_aal2_required' using errcode = '42501';
  end if;

  -- Tylko klucz publiczny P-384 (bez składowej prywatnej `d`); współrzędne 48 B = 64 znaki base64url.
  if p_public_key is null
     or jsonb_typeof(p_public_key) <> 'object'
     or p_public_key ->> 'kty' is distinct from 'EC'
     or p_public_key ->> 'crv' is distinct from 'P-384'
     or coalesce(p_public_key ->> 'x', '') !~ '^[A-Za-z0-9_-]{64}$'
     or coalesce(p_public_key ->> 'y', '') !~ '^[A-Za-z0-9_-]{64}$'
     or p_public_key ? 'd' then
    raise exception 'trusted_device_key_format' using errcode = '22023';
  end if;
  if v_label = '' then
    v_label := 'Przeglądarka';
  end if;

  delete from public.trusted_devices td
   where td.user_id = v_uid
     and (td.expires_at <= now() or td.id = p_replaces);

  insert into public.trusted_devices (user_id, public_key, label)
  values (
    v_uid,
    jsonb_build_object('kty', 'EC', 'crv', 'P-384', 'x', p_public_key ->> 'x', 'y', p_public_key ->> 'y'),
    v_label
  )
  returning id, expires_at into v_id, v_expires;

  -- Najwyżej 10 zaufanych przeglądarek na konto: najstarsze wypadają.
  delete from public.trusted_devices td
   where td.id in (
     select t.id from public.trusted_devices t
      where t.user_id = v_uid
      order by t.created_at desc
     offset 10
   );

  perform public.log_audit('trusted_device.register', 'trusted_device', v_id,
    jsonb_build_object('label', v_label, 'replaced', p_replaces is not null));

  return jsonb_build_object('id', v_id, 'expires_at', v_expires);
end;
$$;

revoke all on function public.register_trusted_device(jsonb, text, uuid) from public, anon;
grant execute on function public.register_trusted_device(jsonb, text, uuid) to authenticated;

comment on table public.trusted_devices is
  'Zaufane przeglądarki (klucz publiczny ECDSA P-384; P-256 tylko sprzed 20261207120000, do wygaśnięcia) do logowania PIN-em + 2FA z ekranu wyboru profilu. Tylko RPC / service_role.';
