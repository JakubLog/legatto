import { useEffect, useState } from 'react';
import { Loader2, Mail, Save } from 'lucide-react';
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
  type GetResponseSettings,
} from '@/hooks/useNewsletter';
import { useSecretSettingsStatus } from '@/hooks/useSecretSettings';
import { NEWSLETTER_PROVIDER_SECRET } from '@/lib/integration-providers';

interface Props {
  /** GetResponse jest aktywnym dostawcą; inaczej "Zapisz" przełącza na niego newsletter. */
  active: boolean;
}

export function GetResponseSettingsCard({ active }: Props) {
  const settingsQ = useNewsletterSettings();
  const secretsQ = useSecretSettingsStatus();
  const saveMut = useSaveNewsletterSettings();
  const [form, setForm] = useState<GetResponseSettings | null>(null);
  // Nowy klucz wpisany przez Posła; zapisany klucz nigdy nie wraca do przeglądarki.
  const [newKey, setNewKey] = useState('');

  useEffect(() => {
    if (settingsQ.data && !form) setForm(settingsQ.data.getresponse);
  }, [settingsQ.data, form]);

  // Proxy łączy się z API aktywnego dostawcy kluczem z Vault - status i listy dopiero dla
  // aktywnego GetResponse z ZAPISANYM kluczem (inaczej 409 NEWSLETTER_NOT_CONFIGURED).
  const keyStatus = secretsQ.data?.[NEWSLETTER_PROVIDER_SECRET.getresponse];
  const hasKey = keyStatus?.configured === true;
  const statusQ = useNewsletterStatus(active && hasKey);
  const connected = active && hasKey && statusQ.data?.ok === true;
  const listsQ = useNewsletterLists(connected);
  const sendersQ = useNewsletterSenders(connected);

  const updateField = <K extends keyof GetResponseSettings>(field: K, value: GetResponseSettings[K]) => {
    setForm((prev) => (prev ? { ...prev, [field]: value } : prev));
  };

  // Przełączenie bez klucza zostawiłoby newsletter bez działającego dostawcy (409 przy synchronizacji zgód).
  const canActivate = hasKey || Boolean(newKey.trim());

  const handleSave = async () => {
    if (!form) return;
    const activate = !active && canActivate;
    try {
      await saveMut.mutateAsync({
        provider: 'getresponse',
        patch: form,
        api_key: newKey.trim() ? newKey : undefined,
        activate,
      });
      setNewKey('');
      toast.success(
        activate
          ? 'Newsletter wysyłany przez GetResponse'
          : active
            ? 'Konfiguracja GetResponse zapisana'
            : 'Konfiguracja GetResponse zapisana - dodaj klucz API, żeby przełączyć newsletter',
      );
    } catch (err) {
      toast.error('Nie udało się zapisać konfiguracji', {
        description: err instanceof Error ? err.message : 'Nieznany błąd',
      });
    }
  };

  const handleRemoveKey = async () => {
    try {
      await saveMut.mutateAsync({ provider: 'getresponse', api_key: null });
      setNewKey('');
      toast.success('Klucz API GetResponse usunięty');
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
      ? 'Dostępne po zapisaniu (przełączeniu na GetResponse)'
      : null;

  return (
    <SettingsCard
      icon={Mail}
      title="Konto GetResponse"
      description="Klucz API, domyślna lista odbiorców i adres nadawcy kampanii."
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
          {active ? 'Zapisz' : canActivate ? 'Zapisz i używaj GetResponse' : 'Zapisz bez przełączania'}
        </Button>
      }
    >
      <div className="space-y-5">
        <ApiKeyField
          provider="getresponse"
          keyStatus={keyStatus}
          value={newKey}
          onChange={setNewKey}
          onRemove={() => void handleRemoveKey()}
          disabled={saveMut.isPending}
          placeholder="np. abc123def456..."
          help={
            <>
              Wygeneruj w GetResponse: <strong>Ustawienia &rarr; Integracje i API &rarr; API</strong>.
            </>
          }
        />

        {active && hasKey && <NewsletterConnection status={statusQ.data} error={statusQ.error} />}

        <div className="grid gap-4 @md:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="gr-list">Domyślna lista (campaign)</Label>
            <SearchSelect
              id="gr-list"
              value={form.default_list_id || null}
              onChange={(v) => updateField('default_list_id', v ?? '')}
              disabled={!listsQ.data || listsQ.data.length === 0}
              loading={listsQ.isLoading}
              noneLabel="(brak)"
              placeholder={listsQ.isLoading ? 'Ładuje listy...' : (unavailableHint ?? 'Wybierz listę')}
              options={(listsQ.data ?? []).map((l) => ({ value: l.id, label: l.name }))}
            />
            {form.default_list_id && (
              <p className="text-xs text-muted-foreground">
                ID: <code className="rounded bg-muted px-1 py-0.5">{form.default_list_id}</code>
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="gr-from-field">Adres nadawcy (from-field)</Label>
            <SearchSelect
              id="gr-from-field"
              value={form.from_field_id || null}
              onChange={(v) => {
                if (!v) {
                  updateField('from_field_id', '');
                  return;
                }
                updateField('from_field_id', v);
                const sender = sendersQ.data?.senders.find((s) => s.id === v);
                if (sender) {
                  updateField('from_email', sender.email);
                  if (!form.from_name) updateField('from_name', sender.name);
                }
              }}
              disabled={!sendersQ.data || sendersQ.data.senders.length === 0}
              loading={sendersQ.isLoading}
              noneLabel="(brak)"
              placeholder={sendersQ.isLoading ? 'Ładuje adresy...' : (unavailableHint ?? 'Wybierz adres')}
              options={(sendersQ.data?.senders ?? []).map((s) => ({ value: s.id, label: `${s.name} (${s.email})` }))}
            />
          </div>
        </div>

        <div className="grid gap-4 @md:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="gr-from-name">Nazwa nadawcy (display)</Label>
            <Input
              id="gr-from-name"
              value={form.from_name}
              onChange={(e) => updateField('from_name', e.target.value)}
              placeholder="np. Jan Kowalski"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="gr-reply-to">Reply-to (opcjonalne)</Label>
            <Input
              id="gr-reply-to"
              type="email"
              value={form.reply_to_email}
              onChange={(e) => updateField('reply_to_email', e.target.value)}
              placeholder="np. biuro@example.pl"
            />
            <p className="text-xs text-muted-foreground">
              Jeśli ustawione, wymaga osobnego from-field-id w GetResponse. Zostaw puste &mdash; odpowiedzi trafią na
              adres nadawcy.
            </p>
          </div>
        </div>
      </div>
    </SettingsCard>
  );
}
