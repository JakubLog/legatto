import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { Loader2 } from 'lucide-react';
import { PasswordSetupScreen } from './PasswordSetupScreen';
import { MfaEnrollmentScreen } from './MfaEnrollmentScreen';
import { MfaChallengeScreen } from './MfaChallengeScreen';
import { authGate } from './authGate';
import { RememberThisDevice } from '@/components/auth/RememberThisDevice';

export function ProtectedRoute() {
  const { session, profile, loading, mfa, passwordRecovery } = useAuth();
  const location = useLocation();

  if (loading || mfa.loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!session) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  if (!profile) {
    return <Navigate to="/login?reason=no_profile" replace />;
  }

  if (!profile.is_active) {
    return <Navigate to="/login?reason=inactive" replace />;
  }

  // Kolejność (authGate.ts): kod 2FA (konto z 2FA, sesja aal1) → ustawienie hasła (zaproszenie albo link
  // odzyskania) → wpięcie 2FA (wymuszone dla wszystkich) → aplikacja.
  const gate = authGate({
    passwordSet: profile.password_set,
    passwordRecovery,
    hasVerifiedTotp: mfa.verifiedTotp !== null,
    currentLevel: mfa.currentLevel,
    nextLevel: mfa.nextLevel,
  });
  if (gate === 'mfa_challenge') return <MfaChallengeScreen />;
  if (gate === 'password_setup') return <PasswordSetupScreen />;
  if (gate === 'mfa_enroll') return <MfaEnrollmentScreen />;

  return (
    <>
      <RememberThisDevice />
      <Outlet />
    </>
  );
}
