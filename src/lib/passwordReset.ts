// Samodzielny reset hasła z ekranu logowania (instalacja biurowa z wysyłką e-maili przez Resend).
//
// Dostępność: GET /api/notifications?op=auth_email (bez sesji) → { password_reset } - prawda tylko na VPS
// z kluczem Resend i nadawcą. Mail resetu wysyła GoTrue przez Send Email Hook aplikacji; link prowadzi na
// /login tego samego hosta (oba hosty są na liście GOTRUE_URI_ALLOW_LIST), AuthContext łapie
// PASSWORD_RECOVERY, a ProtectedRoute pokazuje ekran nowego hasła i potem 2FA.
//
// Bez wyliczania kont: każda odpowiedź serwera (także błąd, limit albo nieudana wysyłka - dotyczą tylko
// istniejących adresów) daje ten sam komunikat. Inny wynik tylko przy braku połączenia (status 0).

export const RESET_SENT_MESSAGE =
  'Jeśli konto z tym adresem istnieje, wysłaliśmy na nie link do ustawienia nowego hasła. Sprawdź skrzynkę (także spam). Link jest jednorazowy.';

export const RESET_OFFLINE_MESSAGE = 'Brak połączenia z serwerem biura. Sprawdź sieć i spróbuj ponownie.';

/** Stopka ekranu logowania bez samodzielnego resetu. */
export const RESET_BY_ADMIN_HINT =
  'Nie pamiętasz hasła? Poproś administratora biura o nowy link do CRM (panel biura → Osoby).';

export type ResetOutcome = 'sent' | 'offline';

/** Część klienta Auth używana do resetu (supabase.auth). */
export interface ResetAuth {
  resetPasswordForEmail(
    email: string,
    options: { redirectTo: string },
  ): Promise<{ error: { status?: number } | null }>;
}

export async function requestPasswordReset(auth: ResetAuth, email: string, redirectTo: string): Promise<ResetOutcome> {
  try {
    const { error } = await auth.resetPasswordForEmail(email.trim().toLowerCase(), { redirectTo });
    // fetch() bez odpowiedzi = AuthRetryableFetchError ze statusem 0; każda odpowiedź serwera jest neutralna.
    return error && !error.status ? 'offline' : 'sent';
  } catch {
    return 'offline';
  }
}

/** Czy pokazać „Nie pamiętam hasła”; każdy błąd = nie (zostaje podpowiedź o administratorze). */
export async function fetchPasswordResetAvailable(fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchFn('/api/notifications?op=auth_email', { headers: { Accept: 'application/json' }, cache: 'no-store' });
    if (!res.ok) return false;
    const body: unknown = await res.json();
    return typeof body === 'object' && body !== null && 'password_reset' in body && body.password_reset === true;
  } catch {
    return false;
  }
}
