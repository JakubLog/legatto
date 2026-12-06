import { useState, type ReactNode } from 'react';
import { CheckCircle2, Eye, EyeOff, Loader2, XCircle } from 'lucide-react';

import { StatusPill } from '@/components/admin/AdminUi';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { SecretSettingStatus } from '@/hooks/useSecretSettings';
import type { NewsletterStatus } from '@/hooks/useNewsletter';
import { NEWSLETTER_PROVIDER_LABELS, type NewsletterProviderId } from '@/lib/integration-providers';

// Wspólne elementy kart dostawców newslettera (GetResponse, Resend) w Integracje → Newsletter.

interface ApiKeyFieldProps {
  provider: NewsletterProviderId;
  keyStatus: SecretSettingStatus | undefined;
  value: string;
  onChange: (value: string) => void;
  onRemove: () => void;
  disabled: boolean;
  placeholder: string;
  /** Skąd wziąć klucz (instrukcja pod polem). */
  help: ReactNode;
}

/** Klucz API dostawcy: write-only (widać tylko końcówkę zapisanego klucza). */
export function ApiKeyField({ provider, keyStatus, value, onChange, onRemove, disabled, placeholder, help }: ApiKeyFieldProps) {
  const [show, setShow] = useState(false);
  const label = NEWSLETTER_PROVIDER_LABELS[provider];
  const id = `newsletter-${provider}-api-key`;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>Klucz API {label}</Label>
      {keyStatus?.configured && (
        <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground">
          <span>
            Zapisany klucz: <code className="font-mono text-foreground">{keyStatus.hint ?? '••••'}</code>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 text-destructive hover:text-destructive"
            onClick={onRemove}
            disabled={disabled}
          >
            Usuń klucz
          </Button>
        </div>
      )}
      <div className="relative">
        <Input
          id={id}
          type={show ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={keyStatus?.configured ? 'Wklej nowy klucz, aby zastąpić zapisany' : placeholder}
          autoComplete="off"
          className="pr-10 font-mono"
        />
        <button
          type="button"
          onClick={() => setShow((v) => !v)}
          className="absolute inset-y-0 right-0 flex items-center rounded-r-lg px-3 text-muted-foreground hover:text-foreground"
          aria-label={show ? 'Ukryj klucz' : 'Pokaż klucz'}
        >
          {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
      <div className="text-xs text-muted-foreground">
        {help} Zapisany klucz nie jest odczytywany przez przeglądarkę (widać tylko jego końcówkę).
      </div>
      {value.trim() && (
        <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          Klucz nie jest jeszcze zapisany. Kliknij <strong>Zapisz</strong>, żeby aplikacja mogła sprawdzić połączenie
          z {label}.
        </p>
      )}
    </div>
  );
}

interface StatusBadgeProps {
  hasKey: boolean;
  /** Dostawca jest aktywny (app_settings.newsletter_provider) - tylko wtedy proxy łączy się z jego API. */
  active: boolean;
  isLoading: boolean;
  status: NewsletterStatus | undefined;
  error: Error | null;
}

export function NewsletterStatusBadge({ hasKey, active, isLoading, status, error }: StatusBadgeProps) {
  if (!hasKey) return <StatusPill tone="neutral">Nieskonfigurowane</StatusPill>;
  if (!active) return <StatusPill tone="neutral">Nieaktywny</StatusPill>;
  if (isLoading) {
    return (
      <StatusPill tone="warning" icon={<Loader2 className="h-3 w-3 animate-spin" />}>
        Sprawdzam...
      </StatusPill>
    );
  }
  if (error || status?.ok === false) {
    return (
      <StatusPill tone="danger" title={status?.error ?? error?.message} icon={<XCircle className="h-3 w-3" />}>
        Błąd
      </StatusPill>
    );
  }
  if (status?.ok) {
    return (
      <StatusPill tone="success" icon={<CheckCircle2 className="h-3 w-3" />}>
        Połączono
      </StatusPill>
    );
  }
  return null;
}

/** Wynik check_status aktywnego dostawcy: konto albo powód błędu. */
export function NewsletterConnection({ status, error }: { status: NewsletterStatus | undefined; error: Error | null }) {
  if (status?.ok) {
    const account = [status.account?.name, status.account?.email].filter(Boolean).join(' · ');
    return (
      <div className="flex items-start gap-2.5 rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-3 text-xs">
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <div>
          <p className="font-medium text-foreground">Połączono z kontem {NEWSLETTER_PROVIDER_LABELS[status.provider]}</p>
          {account && <p className="mt-1 text-muted-foreground">{account}</p>}
        </div>
      </div>
    );
  }
  const reason = status?.error ?? error?.message;
  if (!status && !error) return null;
  return (
    <div className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs">
      <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
      <div>
        <p className="font-medium text-foreground">Nie udało się połączyć z dostawcą</p>
        {reason && <p className="mt-1 break-words text-muted-foreground">{reason}</p>}
      </div>
    </div>
  );
}
