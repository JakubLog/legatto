// Kolejność ekranów ProtectedRoute po zalogowaniu (bez Reacta, żeby dało się ją testować).
//
// Konto z wpiętym 2FA przechodzi kod 2FA PRZED ustawieniem hasła: GoTrue (od v2.15x) odrzuca zmianę hasła
// w sesji aal1, gdy konto ma 2FA („AAL2 session is required to update email or password when MFA is
// enabled”). Sesja z linku odzyskania (reset hasła e-mailem, „Nowy link do CRM” w panelu biura) jest aal1,
// więc bez tej kolejności nowe hasło nie dałoby się zapisać. Konto bez 2FA (zaproszenie, odebrany dostęp,
// reset 2FA) ustawia hasło, a potem wpina 2FA.

export type AuthGate = 'mfa_challenge' | 'password_setup' | 'mfa_enroll' | 'app';

export interface AuthGateInput {
  passwordSet: boolean;
  passwordRecovery: boolean;
  hasVerifiedTotp: boolean;
  currentLevel: string | null;
  nextLevel: string | null;
}

export function authGate(s: AuthGateInput): AuthGate {
  const challengePending = s.hasVerifiedTotp && s.currentLevel === 'aal1' && s.nextLevel === 'aal2';
  if (challengePending) return 'mfa_challenge';
  if (!s.passwordSet || s.passwordRecovery) return 'password_setup';
  if (!s.hasVerifiedTotp) return 'mfa_enroll';
  return 'app';
}
