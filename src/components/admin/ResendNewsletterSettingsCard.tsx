import { useEffect, useState } from 'react';
import { CheckCircle2, CircleAlert, Loader2, Mail, Save } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { ErrorNotice, SettingsCard, SettingsCardSkeleton } from '@/components/admin/AdminUi';
import { ApiKeyField, NewsletterConnection, NewsletterStatusBadge } from '@/components/admin/NewsletterProviderUi';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SearchSelect } from '@/components/ui/search-select';

import {
  useNewsletterLists,
  useNewsletterSenders,
  useNewsletterSettings,
  useNewsletterStatus,
  useSaveNewsletterSettings,
  type NewsletterDomain,
  type ResendNewsletterSettings,
} from '@/hooks/useNewsletter';
import { useSecretSettingsStatus } from '@/hooks/useSecretSettings';
import { NEWSLETTER_PROVIDER_SECRET } from '@/lib/integration-providers';

interface Props {
  /** Resend jest aktywnym dostawcą newslettera; inaczej "Zapisz" przełącza na niego newsletter. */
  active: boolean;
}

/**
 * Newsletter przez Resend (Broadcasts + Segments + Contacts). Klucz jest osobny od klucza Resend
 * powiadomień (resend_api_key): kontakty, segmenty i broadcasty wymagają uprawnienia Full access.
 * Nadawcą może być dowolny adres w domenie zweryfikowanej w Resend.
 */
export function ResendNewsletterSettingsCard({ active }: Props) {
  const settingsQ = useNewsletterSettings();
  const secretsQ = useSecretSettingsStatus();
  const saveMut = useSaveNewsletterSettings();
  const [form, setForm] = useState<ResendNewsletterSettings | null>(null);
  const [newKey, setNewKey] = useState('');

  useEffect(() => {
    if (settingsQ.data && !form) setForm(settingsQ.data.resend);
  }, [settingsQ.data, form]);

  const keyStatus = secretsQ.data?.[NEWSLETTER_PROVIDER_SECRET.resend];
  const hasKey = keyStatus?.configured === true;
  const statusQ = useNewsletterStatus(active && hasKey);
  const connected = active && hasKey && statusQ.data?.ok === true;
  const listsQ = useNewsletterLists(connected);
  const sendersQ = useNewsletterSenders(connected);

  const updateField = <K extends keyof ResendNewsletterSettings>(field: K, value: ResendNewsletterSettings[K]) => {
    setForm((prev) => (prev ? { ...prev, [field]: value } : prev));
  };

  // Przełączenie bez klucza zostawiłoby newsletter bez działającego dostawcy (409 przy synchronizacji zgód).
  const canActivate = hasKey || Boolean(newKey.trim());

  const handleSave = async () => {
    if (!form) return;
    const activate = !active && canActivate;
    try {
      await saveMut.mutateAsync({
        provider: 'resend',
        patch: form,
        api_key: newKey.trim() ? newKey : undefined,
        activate,
      });
      setNewKey('');
      toast.success(
        activate
          ? 'Newsletter wysyłany przez Resend'
          : active
            ? 'Konfiguracja Resend zapisana'
            : 'Konfiguracja Resend zapisana - dodaj klucz API, żeby przełączyć newsletter',
      );
    } catch (err) {
      toast.error('Nie udało się zapisać konfiguracji', {
        description: err instanceof Error ? err.message : 'Nieznany błąd',
      });
    }
  };

  const handleRemoveKey = async () => {
    try {
      await saveMut.mutateAsync({ provider: 'resend', api_key: null });
      setNewKey('');
      toast.success('Klucz API Resend (newsletter) usunięty');
    } catch (err) {
      toast.error('Nie udało się usunąć klucza', {
        description: err instanceof Error ? err.message : 'Nieznany błąd',
      });
    }
  };

  const loadError = settingsQ.error ?? secretsQ.error;
  if (loadError) {
    return <ErrorNotice title="Błąd odczytu konfiguracji" message={loadError.message} />;
  }

  if (settingsQ.isLoading || secretsQ.isLoading || !form) {
    return <SettingsCardSkeleton label="Ładuje konfigurację..." fields={4} />;
  }

  const unavailableHint = !hasKey
    ? 'Najpierw zapisz klucz API'
    : !active
      ? 'Dostępne po zapisaniu (przełączeniu na Resend)'
      : null;

  return (
    <SettingsCard
      icon={Mail}
      title="Konto Resend"
      description="Klucz API, segment odbiorców i adres nadawcy newslettera."
      actions={
        <NewsletterStatusBadge
          hasKey={hasKey}
          active={active}
          isLoading={statusQ.isLoading}
          status={statusQ.data}
          error={statusQ.error}
        />
      }
      footer={
        <Button onClick={handleSave} disabled={saveMut.isPending}>
          {saveMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          {active ? 'Zapisz' : canActivate ? 'Zapisz i używaj Resend' : 'Zapisz bez przełączania'}
        </Button>
      }
    >
      <div className="space-y-5">
        <ApiKeyField
          provider="resend"
          keyStatus={keyStatus}
          value={newKey}
          onChange={setNewKey}
          onRemove={() => void handleRemoveKey()}
          disabled={saveMut.isPending}
          placeholder="re_..."
          help={
            <>
              Utwórz w Resend: <strong>API Keys &rarr; Create API Key</strong> z uprawnieniem{' '}
              <strong>Full access</strong> (klucz „Sending access” nie obsługuje kontaktów, segmentów ani
              broadcastów). To osobny klucz, niezależny od klucza Resend dla powiadomień e-mail (Integracje &rarr;
              Powiadomienia).
            </>
          }
        />

        {active && hasKey && <NewsletterConnection status={statusQ.data} error={statusQ.error} />}

        <div className="space-y-1.5">
          <Label htmlFor="resend-segment">Segment odbiorców</Label>
          <SearchSelect
            id="resend-segment"
            value={form.segment_id || null}
            onChange={(v) => updateField('segment_id', v ?? '')}
            disabled={!listsQ.data || listsQ.data.length === 0}
            loading={listsQ.isLoading}
            noneLabel="(brak)"
            placeholder={
              listsQ.isLoading
                ? 'Ładuje segmenty...'
                : (unavailableHint ?? (listsQ.data?.length === 0 ? 'Brak segmentów w Resend' : 'Wybierz segment'))
            }
            options={(listsQ.data ?? []).map((l) => ({ value: l.id, label: l.name }))}
          />
          <p className="text-xs text-muted-foreground">
            Kontakty ze zgodą na newsletter trafiają do tego segmentu, a kampanie domyślnie wychodzą do niego.
            Segment utworzysz w Resend: <strong>Audience &rarr; Segments</strong>.
          </p>
        </div>

        <div className="grid gap-4 @md:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="resend-from-email">Adres nadawcy</Label>
            <Input
              id="resend-from-email"
              type="email"
              value={form.from_email}
              onChange={(e) => updateField('from_email', e.target.value)}
              placeholder="np. newsletter@poslanka.pl"
            />
            <DomainStatus
              email={form.from_email}
              domains={sendersQ.data?.domains}
              loading={sendersQ.isLoading}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="resend-from-name">Nazwa nadawcy</Label>
            <Input
              id="resend-from-name"
              value={form.from_name}
              onChange={(e) => updateField('from_name', e.target.value)}
              placeholder="np. Jan Kowalski"
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="resend-reply-to">Reply-to (opcjonalne)</Label>
          <Input
            id="resend-reply-to"
            type="email"
            value={form.reply_to_email}
            onChange={(e) => updateField('reply_to_email', e.target.value)}
            placeholder="np. biuro@example.pl"
          />
          <p className="text-xs text-muted-foreground">
            Zostaw puste &mdash; odpowiedzi trafią na adres nadawcy.
          </p>
        </div>
      </div>
    </SettingsCard>
  );
}

/** Czy domena adresu nadawcy jest zweryfikowana w Resend (GET /domains przez list_senders). */
function DomainStatus({
  email,
  domains,
  loading,
}: {
  email: string;
  domains: NewsletterDomain[] | undefined;
  loading: boolean;
}) {
  const domainName = email.trim().split('@')[1]?.toLowerCase() ?? '';
  if (loading) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Sprawdzam domeny w Resend...
      </p>
    );
  }
  if (!domains) {
    return <p className="text-xs text-muted-foreground">Adres w domenie zweryfikowanej w Resend (Domains).</p>;
  }
  const verifiedNames = domains.filter((d) => d.verified).map((d) => d.name);
  const domain = domains.find((d) => d.name.toLowerCase() === domainName);
  if (domainName && domain?.verified) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-emerald-700 dark:text-emerald-400">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> Domena {domain.name} jest zweryfikowana w Resend.
      </p>
    );
  }
  return (
    <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
      <CircleAlert className="mt-px h-3.5 w-3.5 shrink-0" />
      <span>
        {!domainName
          ? 'Wpisz adres w domenie zweryfikowanej w Resend.'
          : domain
            ? `Domena ${domain.name} nie jest jeszcze zweryfikowana - dokończ weryfikację DNS w Resend (Domains).`
            : `Domeny ${domainName} nie ma w Resend - dodaj ją i zweryfikuj w Resend (Domains).`}
        {verifiedNames.length > 0 && ` Zweryfikowane: ${verifiedNames.join(', ')}.`}
      </span>
    </p>
  );
}
