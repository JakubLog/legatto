import { describe, expect, it } from 'vitest';

import { authGate, type AuthGateInput } from './authGate';

const base: AuthGateInput = {
  passwordSet: true,
  passwordRecovery: false,
  hasVerifiedTotp: true,
  currentLevel: 'aal2',
  nextLevel: 'aal2',
};

describe('authGate (ProtectedRoute)', () => {
  it('link odzyskania na koncie z 2FA: najpierw kod 2FA, potem nowe hasło (GoTrue wymaga aal2)', () => {
    const recovery = { ...base, passwordRecovery: true, currentLevel: 'aal1', nextLevel: 'aal2' };
    expect(authGate(recovery)).toBe('mfa_challenge');
    expect(authGate({ ...recovery, currentLevel: 'aal2' })).toBe('password_setup');
  });

  it('zaproszenie (bez hasła i 2FA): hasło, potem wpięcie 2FA', () => {
    const invite = { ...base, passwordSet: false, hasVerifiedTotp: false, currentLevel: 'aal1', nextLevel: 'aal1' };
    expect(authGate(invite)).toBe('password_setup');
    expect(authGate({ ...invite, passwordSet: true })).toBe('mfa_enroll');
  });

  it('zwykłe logowanie: kod 2FA, potem aplikacja', () => {
    expect(authGate({ ...base, currentLevel: 'aal1' })).toBe('mfa_challenge');
    expect(authGate(base)).toBe('app');
  });
});
