import { useEffect, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  Save,
  ServerCog,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { ErrorNotice, SettingsCard, SettingsCardSkeleton, StatusPill } from '@/components/admin/AdminUi';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SearchSelect } from '@/components/ui/search-select';

import {
  useAiConnection,
  useAiSettings,
  useUpdateAiSettings,
  type AiConnection,
} from '@/hooks/useAi';
import { useSecretSettingsStatus, type SecretSettingStatus } from '@/hooks/useSecretSettings';
import { AI_PROVIDER_LABELS, AI_PROVIDER_SECRET, type AiProviderId } from '@/lib/integration-providers';
import { RUNTIME_CONFIG } from '@/lib/runtime-config';
import { cn } from '@/lib/utils';

const CLAUDE_BILLING_URL = 'https://claude.ai/settings/billing';
const CONSOLE_KEYS_URL = 'https://platform.claude.com/settings/keys';
const MISTRAL_KEYS_URL = 'https://console.mistral.ai/api-keys';

const DEFAULT_MODEL_LABEL = 'Domyślny model dostawcy';

const PROVIDER_INFO: Record<AiProviderId, { region: string; placeholder: string }> = {
  anthropic: { region: 'Anthropic, USA', placeholder: 'sk-ant-api03-...' },
  mistral: { region: 'Mistral AI, UE (Francja)', placeholder: 'Wklej klucz API Mistral' },
};

/** Tytuły błędów połączenia; treść szczegółową podaje serwer (`connection.error`). */
const CONNECTION_ERROR_TITLES: Record<string, string> = {
  AI_NOT_CONFIGURED: 'AI nie jest skonfigurowane',
  AI_PROVIDER_UNAVAILABLE: 'Dostawca niedostępny na tej instancji',
  AI_KEY_INVALID: 'Klucz API odrzucony',
  AI_KEY_FORBIDDEN: 'Klucz API bez uprawnień',
  AI_NO_CREDITS: 'Brak środków na koncie API',
  AI_MODEL_NOT_FOUND: 'Model niedostępny',
  AI_RATE_LIMIT: 'Przekroczony limit zapytań',
  AI_UPSTREAM: 'Usługa dostawcy nie odpowiada',
};

interface AiForm {
  provider: AiProviderId;
  /** Pusty string = model domyślny dostawcy. */
  model: string;
  /** Nowy klucz dostawcy `provider`; zapisany klucz nigdy nie wraca do przeglądarki. */
  newKey: string;
}

export function AiSettingsCard() {
  const settingsQ = useAiSettings();
  const secretsQ = useSecretSettingsStatus();
  const connectionQ = useAiConnection();
  const updateMut = useUpdateAiSettings();
  const [form, setForm] = useState<AiForm | null>(null);
  const [showKey, setShowKey] = useState(false);

  // Dostawcy zatwierdzeni przez operatora instancji (na VPS: konsola biura + egress).
  const allowed = RUNTIME_CONFIG.aiProviders;
  const saved = settingsQ.data;

  useEffect(() => {
    if (!saved || form) return;
    // Zapisany dostawca spoza instancji: od razu podpowiadamy dozwolonego (zmiana wymaga zapisu).
    const provider = allowed.includes(saved.provider) ? saved.provider : (allowed[0] ?? saved.provider);
    setForm({ provider, model: saved.model, newKey: '' });
  }, [saved, form, allowed]);

  const connection = connectionQ.data;
  // Błąd zapytania (np. brak uprawnień) = panel jak bez operatora; serwer i tak wybiera env.
  const operatorKey = connection?.operator_managed.key === true || connection?.operator_managed.provider === true;
  const operatorModel = connection?.operator_managed.model === true;

  const loadError = settingsQ.error ?? secretsQ.error;
  if (loadError) {
    return <ErrorNotice title="Błąd odczytu konfiguracji" message={loadError.message} />;
  }

  if (settingsQ.isLoading || secretsQ.isLoading || connectionQ.isLoading || !form || !saved) {
    return <SettingsCardSkeleton label="Ładuję konfigurację AI..." fields={3} />;
  }

  const providerChanged = form.provider !== saved.provider;
  const keys = secretsQ.data;
  const selectedKey = keys?.[AI_PROVIDER_SECRET[form.provider]];
  const hasKey = selectedKey?.configured === true;
  const hasUnsavedKey = Boolean(form.newKey.trim());
  const providerLabel = AI_PROVIDER_LABELS[form.provider];
  // Lista modeli dotyczy zapisanego, aktywnego dostawcy - dla innego wybranego jeszcze jej nie ma.
  const connectionForSelected = !providerChanged && connection?.provider === form.provider ? connection : undefined;
  const models = connectionForSelected?.ok ? connectionForSelected.models : [];
  // Zapisany model zawsze na liście, nawet gdy dostawca go już nie zwraca.
  const modelOptions =
    form.model && !models.some((m) => m.id === form.model)
      ? [{ id: form.model, display_name: form.model }, ...models]
      : models;
  const canConfigure = operatorKey || allowed.length > 0;
  const canSave = canConfigure && !(operatorKey && operatorModel);

  const selectProvider = (provider: AiProviderId) => {
    if (provider === form.provider) return;
    setForm({ provider, model: provider === saved.provider ? saved.model : '', newKey: '' });
    setShowKey(false);
  };

  const handleSave = async () => {
    try {
      await updateMut.mutateAsync({
        provider: !operatorKey && providerChanged ? form.provider : undefined,
        model: operatorModel || providerChanged ? undefined : form.model,
        key: !operatorKey && hasUnsavedKey ? { provider: form.provider, value: form.newKey } : undefined,
      });
      setForm({ ...form, model: providerChanged ? '' : form.model, newKey: '' });
      setShowKey(false);
      toast.success('Konfiguracja AI zapisana');
    } catch (err) {
      toast.error('Nie udało się zapisać konfiguracji', {
        description: err instanceof Error ? err.message : 'Nieznany błąd',
      });
    }
  };

  const handleRemoveKey = async () => {
    try {
      await updateMut.mutateAsync({ key: { provider: form.provider, value: null } });
      setForm({ ...form, newKey: '' });
      toast.success(`Klucz API ${providerLabel} usunięty`);
    } catch (err) {
      toast.error('Nie udało się usunąć klucza', {
        description: err instanceof Error ? err.message : 'Nieznany błąd',
      });
    }
  };

  const connectionError =
    connection?.ok === false && (connection.code !== 'AI_NOT_CONFIGURED' || operatorKey) ? connection : undefined;

  return (
    <SettingsCard
      icon={Sparkles}
      title="Asystent AI"
      description="Dostawca, klucz i model dla asystenta PoliAI, raportów AI budżetu i odczytu załączników. Interpelacje nie zużywają tego klucza."
      actions={
        <AiStatusBadge isLoading={connectionQ.isLoading} connection={connection} error={connectionQ.error} />
      }
      footer={
        canSave ? (
          <Button onClick={handleSave} disabled={updateMut.isPending}>
            {updateMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            Zapisz
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-5">
        {operatorKey ? (
          <div className="space-y-1.5">
            <Label>Dostawca i klucz API</Label>
            <div className="flex items-start gap-2.5 rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
              <ServerCog className="mt-0.5 h-4 w-4 shrink-0 text-foreground" />
              <p>
                <strong className="text-foreground">
                  Dostawcę i klucz AI ustawia operator instancji
                  {connection?.provider ? ` - ${AI_PROVIDER_LABELS[connection.provider]}` : ''}.
                </strong>{' '}
                Nie zmienia się ich w panelu, a klucze zapisane tutaj wcześniej nie są używane. W sprawie klucza lub
                kredytów API skontaktuj się z operatorem.
              </p>
            </div>
          </div>
        ) : allowed.length === 0 ? (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              <strong>Brak dostępnego dostawcy AI.</strong> Operator instancji (na serwerze biura: konsola biura) nie
              zatwierdził żadnego dostawcy AI, więc funkcje AI są wyłączone. W tej sprawie skontaktuj się z
              operatorem.
            </p>
          </div>
        ) : (
          <>
            <div className="space-y-1.5">
              <Label id="ai-provider-label">Dostawca AI</Label>
              {allowed.length === 1 ? (
                <ProviderSummary provider={form.provider} keyStatus={selectedKey} />
              ) : (
                <div role="radiogroup" aria-labelledby="ai-provider-label" className="grid gap-2 sm:grid-cols-2">
                  {allowed.map((provider) => (
                    <ProviderOption
                      key={provider}
                      provider={provider}
                      checked={form.provider === provider}
                      active={saved.provider === provider}
                      keyStatus={keys?.[AI_PROVIDER_SECRET[provider]]}
                      onSelect={() => selectProvider(provider)}
                    />
                  ))}
                </div>
              )}
              {providerChanged && (
                <div className="flex items-start gap-2.5 rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-800 dark:text-sky-300">
                  <ArrowRightLeft className="mt-0.5 h-4 w-4 shrink-0" />
                  <p>
                    Po zapisaniu aktywnym dostawcą zostanie <strong>{providerLabel}</strong>. Rozmowy PoliAI zostają
                    w historii, ale dalsze odpowiedzi i odczyt załączników (OCR) obsłuży nowy dostawca.
                    {keys?.[AI_PROVIDER_SECRET[saved.provider]]?.configured &&
                      ` Klucz ${AI_PROVIDER_LABELS[saved.provider]} zostaje zapisany - możesz do niego wrócić.`}
                    {!hasKey && !hasUnsavedKey && (
                      <strong className="mt-1 block">
                        Wklej klucz API {providerLabel}, inaczej funkcje AI przestaną działać.
                      </strong>
                    )}
                  </p>
                </div>
              )}
            </div>

            {form.provider === 'anthropic' ? <AnthropicSteps /> : <MistralSteps />}

            <div className="space-y-1.5">
              <Label htmlFor="ai-api-key">Klucz API {providerLabel}</Label>
              {hasKey && (
                <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground">
                  <span>
                    Zapisany klucz: <code className="font-mono text-foreground">{selectedKey?.hint ?? '••••'}</code>
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-destructive hover:text-destructive"
                    onClick={() => void handleRemoveKey()}
                    disabled={updateMut.isPending}
                  >
                    Usuń klucz
                  </Button>
                </div>
              )}
              <div className="relative">
                <Input
                  id="ai-api-key"
                  type={showKey ? 'text' : 'password'}
                  value={form.newKey}
                  onChange={(e) => setForm({ ...form, newKey: e.target.value })}
                  placeholder={
                    hasKey ? 'Wklej nowy klucz, aby zastąpić zapisany' : PROVIDER_INFO[form.provider].placeholder
                  }
                  autoComplete="off"
                  className="pr-10 font-mono"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  className="absolute inset-y-0 right-0 flex items-center rounded-r-lg px-3 text-muted-foreground hover:text-foreground"
                  aria-label={showKey ? 'Ukryj klucz' : 'Pokaż klucz'}
                >
                  {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              <p className="text-xs text-muted-foreground">
                Zapisany klucz nie jest odczytywany przez przeglądarkę (widać tylko jego końcówkę). Funkcje AI
                korzystają z niego wyłącznie po stronie serwera. Każdy dostawca ma osobny klucz.
              </p>
              {hasUnsavedKey && (
                <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                  Klucz nie jest jeszcze zapisany. Kliknij <strong>Zapisz</strong>, żeby sprawdzić połączenie z{' '}
                  {providerLabel}.
                </p>
              )}
            </div>
          </>
        )}

        {connectionError && (
          <div className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
            <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-0.5">
              <p className="font-medium">
                {CONNECTION_ERROR_TITLES[connectionError.code] ?? 'Błąd połączenia z dostawcą AI'}
                {connectionError.provider ? ` - ${AI_PROVIDER_LABELS[connectionError.provider]}` : ''}
              </p>
              <p>{connectionError.error}</p>
              {connectionError.code === 'AI_PROVIDER_UNAVAILABLE' && !operatorKey && allowed.length > 0 && (
                <p>Wybierz dostępnego dostawcę powyżej i zapisz.</p>
              )}
            </div>
          </div>
        )}

        {canConfigure && (
          <div className="space-y-1.5">
            <Label htmlFor="ai-model">Model</Label>
            {operatorModel ? (
              <Input
                id="ai-model"
                value={connection?.ok ? connection.model : ''}
                placeholder="Ustawiony przez operatora"
                readOnly
                disabled
                className="font-mono"
              />
            ) : providerChanged ? (
              <Input id="ai-model" value="" placeholder={DEFAULT_MODEL_LABEL} readOnly disabled />
            ) : models.length > 0 ? (
              <SearchSelect
                id="ai-model"
                value={form.model}
                onChange={(model) => setForm({ ...form, model: model ?? '' })}
                placeholder={DEFAULT_MODEL_LABEL}
                noneLabel={DEFAULT_MODEL_LABEL}
                options={modelOptions.map((m) => ({
                  value: m.id,
                  label: m.display_name,
                  description: m.display_name === m.id ? undefined : m.id,
                }))}
              />
            ) : (
              <Input
                id="ai-model"
                value={form.model}
                onChange={(e) => setForm({ ...form, model: e.target.value })}
                placeholder={DEFAULT_MODEL_LABEL}
                className="font-mono"
              />
            )}
            <p className="text-xs text-muted-foreground">
              {operatorModel
                ? 'Model ustawia operator instancji - nie zmienia się go w panelu.'
                : providerChanged
                  ? `Po zapisaniu ${providerLabel} użyje domyślnego modelu. Listę modeli zobaczysz po zapisaniu działającego klucza.`
                  : models.length > 0
                    ? 'Lista modeli dostępnych dla klucza. Mocniejszy model szybciej zużywa środki na koncie API.'
                    : 'Lista modeli pojawi się po zapisaniu działającego klucza. Puste pole = domyślny model dostawcy.'}
            </p>
            {!providerChanged && !form.model && connectionForSelected?.ok && (
              <p className="text-xs text-muted-foreground">
                {DEFAULT_MODEL_LABEL}: <code className="font-mono text-foreground">{connectionForSelected.model}</code>
              </p>
            )}
            {connection?.ok && !connection.model_available && !providerChanged && (
              <p className="flex items-start gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
                {operatorModel ? (
                  <span>
                    Model <code className="font-mono">{connection.model}</code> ustawiony przez operatora nie jest
                    dostępny dla tego klucza. Skontaktuj się z operatorem instancji.
                  </span>
                ) : (
                  <span>
                    Zapisany model <code className="font-mono">{connection.model}</code> nie jest dostępny dla tego
                    klucza. Wybierz inny i zapisz.
                  </span>
                )}
              </p>
            )}
          </div>
        )}
      </div>
    </SettingsCard>
  );
}

function KeyStatusPill({ status }: { status: SecretSettingStatus | undefined }) {
  return status?.configured ? (
    <StatusPill tone="success">
      Klucz <code className="font-mono">{status.hint ?? '••••'}</code>
    </StatusPill>
  ) : (
    <StatusPill tone="neutral">Brak klucza</StatusPill>
  );
}

/** Jedyny dostawca dostępny na instancji - bez wyboru, tylko etykieta. */
function ProviderSummary({ provider, keyStatus }: { provider: AiProviderId; keyStatus: SecretSettingStatus | undefined }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border bg-muted/30 px-3 py-2">
      <ProviderName provider={provider} />
      <KeyStatusPill status={keyStatus} />
    </div>
  );
}

function ProviderOption({
  provider,
  checked,
  active,
  keyStatus,
  onSelect,
}: {
  provider: AiProviderId;
  checked: boolean;
  active: boolean;
  keyStatus: SecretSettingStatus | undefined;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      onClick={onSelect}
      className={cn(
        'flex flex-col items-start gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors',
        checked ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'hover:bg-muted/60',
      )}
    >
      <ProviderName provider={provider} />
      <span className="flex flex-wrap gap-1.5">
        {active && <StatusPill tone="primary">Aktywny</StatusPill>}
        <KeyStatusPill status={keyStatus} />
      </span>
    </button>
  );
}

function ProviderName({ provider }: { provider: AiProviderId }) {
  return (
    <span className="min-w-0">
      <span className="block text-sm font-medium text-foreground">{AI_PROVIDER_LABELS[provider]}</span>
      <span className="block text-xs text-muted-foreground">{PROVIDER_INFO[provider].region}</span>
    </span>
  );
}

function StepLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-0.5 font-medium text-primary hover:underline"
    >
      {children}
      <ExternalLink className="h-3 w-3" />
    </a>
  );
}

function AnthropicSteps() {
  return (
    <ol className="space-y-2 rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
      <li>
        <strong className="text-foreground">1.</strong> Na claude.ai (konto z planem <strong>Max</strong>, min. 7 dni)
        otwórz <StepLink href={CLAUDE_BILLING_URL}>Settings → Billing</StepLink> i w sekcji{' '}
        <strong>API credits</strong> kliknij <strong>Link organization</strong>.
      </li>
      <li>
        <strong className="text-foreground">2.</strong> W podlinkowanej organizacji utwórz klucz:{' '}
        <StepLink href={CONSOLE_KEYS_URL}>Claude Console → API keys</StepLink>.
      </li>
      <li>
        <strong className="text-foreground">3.</strong> Wklej klucz poniżej i zapisz.
      </li>
      <li className="border-t pt-2">
        Max 5x daje $100, a Max 20x $200 kredytów miesięcznie. Kredyty nie przechodzą na kolejny miesiąc i nie
        zmniejszają limitów czatu w Claude. Po ich wyczerpaniu AI w systemie zatrzymuje się do odnowienia, chyba że
        organizacja ma dokupione kredyty.
      </li>
    </ol>
  );
}

function MistralSteps() {
  return (
    <ol className="space-y-2 rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
      <li>
        <strong className="text-foreground">1.</strong> Zaloguj się do La Plateforme Mistral AI i utwórz klucz:{' '}
        <StepLink href={MISTRAL_KEYS_URL}>console.mistral.ai → API keys</StepLink>.
      </li>
      <li>
        <strong className="text-foreground">2.</strong> Wklej klucz poniżej i zapisz.
      </li>
      <li className="border-t pt-2">
        Mistral AI przetwarza dane w UE (Francja). Zużycie API rozliczane jest na koncie Mistral (La Plateforme) -
        kredyty planu Claude Max tu nie działają.
      </li>
    </ol>
  );
}

/** Status połączenia z dostawcą AI; współdzielony z kafelkiem na liście integracji. */
export function AiStatusBadge({
  isLoading,
  connection,
  error,
}: {
  isLoading: boolean;
  connection: AiConnection | undefined;
  error: Error | null;
}) {
  if (isLoading) {
    return (
      <StatusPill tone="warning" icon={<Loader2 className="h-3 w-3 animate-spin" />}>
        Sprawdzam...
      </StatusPill>
    );
  }
  if (connection?.ok === false && connection.code === 'AI_NOT_CONFIGURED') {
    return <StatusPill tone="neutral">Nieskonfigurowane</StatusPill>;
  }
  if (connection?.ok === false && connection.code === 'AI_PROVIDER_UNAVAILABLE') {
    return (
      <StatusPill tone="warning" title={connection.error} icon={<AlertTriangle className="h-3 w-3" />}>
        Zmień dostawcę
      </StatusPill>
    );
  }
  if (error || connection?.ok === false) {
    return (
      <StatusPill
        tone="danger"
        title={error?.message ?? (connection?.ok === false ? connection.error : undefined)}
        icon={<XCircle className="h-3 w-3" />}
      >
        Błąd
      </StatusPill>
    );
  }
  if (connection?.ok && !connection.model_available) {
    return (
      <StatusPill tone="warning" icon={<AlertTriangle className="h-3 w-3" />}>
        Zmień model
      </StatusPill>
    );
  }
  if (connection?.ok) {
    return (
      <StatusPill tone="success" icon={<CheckCircle2 className="h-3 w-3" />}>
        Połączono
      </StatusPill>
    );
  }
  return null;
}
