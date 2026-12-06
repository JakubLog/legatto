import { useState } from 'react';
import { AlertTriangle, Mail, Send } from 'lucide-react';

import { Page, PageHeader } from '@/components/layout/Page';
import { BackToIntegrations } from '@/components/admin/BackToIntegrations';
import { ErrorNotice, SettingsCard, SettingsCardSkeleton, StatusPill } from '@/components/admin/AdminUi';
import { GetResponseSettingsCard } from '@/components/admin/GetResponseSettingsCard';
import { ResendNewsletterSettingsCard } from '@/components/admin/ResendNewsletterSettingsCard';
import { NewsletterDefaultsCard } from '@/components/admin/NewsletterDefaultsCard';
import { useNewsletterSettings } from '@/hooks/useNewsletter';
import { useSecretSettingsStatus } from '@/hooks/useSecretSettings';
import {
  NEWSLETTER_PROVIDER_LABELS,
  NEWSLETTER_PROVIDER_SECRET,
  type NewsletterProviderId,
} from '@/lib/integration-providers';
import { RUNTIME_CONFIG } from '@/lib/runtime-config';
import { cn } from '@/lib/utils';

const PROVIDER_INFO: Record<NewsletterProviderId, string> = {
  getresponse: 'Listy, kampanie i statystyki w panelu GetResponse',
  resend: 'Broadcasty i segmenty Resend, wysyłka z własnej domeny',
};

/**
 * Integracje → Newsletter: wybór dostawcy (tylko zatwierdzeni na instancji, RUNTIME_CONFIG) i
 * konfiguracja jego konta. Wybór w radiogroup jest lokalny - aktywnym dostawcą
 * (app_settings.newsletter_provider) staje się po "Zapisz" w jego karcie.
 */
export default function IntegracjeNewsletter() {
  const allowed = RUNTIME_CONFIG.newsletterProviders;
  const settingsQ = useNewsletterSettings();
  const secretsQ = useSecretSettingsStatus();
  const [picked, setPicked] = useState<NewsletterProviderId | null>(null);

  const saved = settingsQ.data?.provider;
  const savedAllowed = saved !== undefined && allowed.includes(saved);
  const selected = picked ?? (savedAllowed ? saved : allowed[0]) ?? null;

  return (
    <Page narrow>
      <BackToIntegrations />
      <PageHeader
        icon={Mail}
        title="Newsletter"
        description={
          <>
            Dostawca wysyłki, klucz API, lista odbiorców i adres nadawcy. Wykorzystywane przez moduł{' '}
            <strong>Kampanie e-mail</strong> i zgody na newsletter w kontaktach.
          </>
        }
      />

      {allowed.length === 0 ? (
        <ErrorNotice
          title="Brak zatwierdzonego dostawcy newslettera"
          message="Na tej instancji nie zatwierdzono żadnego dostawcy newslettera. Dostawcę (GetResponse albo Resend) zatwierdza operator instancji - na serwerze biura w konsoli biura."
        />
      ) : settingsQ.isLoading ? (
        <SettingsCardSkeleton label="Ładuje konfigurację..." fields={2} />
      ) : settingsQ.error ? (
        <ErrorNotice title="Błąd odczytu konfiguracji" message={settingsQ.error.message} />
      ) : (
        selected && (
          <>
            <SettingsCard
              icon={Send}
              title="Dostawca newslettera"
              description={
                allowed.length > 1
                  ? 'Wybierz, przez kogo biuro wysyła newsletter. Każdy dostawca ma własny klucz API i ustawienia.'
                  : `Na tej instancji newsletter wysyła ${NEWSLETTER_PROVIDER_LABELS[selected]}.`
              }
            >
              <div className="space-y-3">
                {allowed.length > 1 && (
                  <div role="radiogroup" aria-label="Dostawca newslettera" className="grid gap-2 sm:grid-cols-2">
                    {allowed.map((provider) => (
                      <button
                        key={provider}
                        type="button"
                        role="radio"
                        aria-checked={selected === provider}
                        onClick={() => setPicked(provider)}
                        className={cn(
                          'flex flex-col items-start gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors',
                          selected === provider ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'hover:bg-muted/60',
                        )}
                      >
                        <span className="min-w-0">
                          <span className="block text-sm font-medium text-foreground">
                            {NEWSLETTER_PROVIDER_LABELS[provider]}
                          </span>
                          <span className="block text-xs text-muted-foreground">{PROVIDER_INFO[provider]}</span>
                        </span>
                        <span className="flex flex-wrap gap-1.5">
                          {saved === provider && <StatusPill tone="primary">Aktywny</StatusPill>}
                          {secretsQ.data?.[NEWSLETTER_PROVIDER_SECRET[provider]].configured ? (
                            <StatusPill tone="success">Klucz zapisany</StatusPill>
                          ) : (
                            <StatusPill tone="neutral">Brak klucza</StatusPill>
                          )}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {saved && saved !== selected && (
                  <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                    <AlertTriangle className="mt-px h-4 w-4 shrink-0" />
                    <span>
                      {savedAllowed
                        ? `Teraz newsletter wysyła ${NEWSLETTER_PROVIDER_LABELS[saved]}. `
                        : `Dotychczasowy dostawca (${NEWSLETTER_PROVIDER_LABELS[saved]}) nie jest dostępny na tej instancji. `}
                      Po zapisaniu karty poniżej wysyłka, historia kampanii i synchronizacja zgód przejdą na{' '}
                      {NEWSLETTER_PROVIDER_LABELS[selected]}. Odbiorcy nie są kopiowani między dostawcami
                      {savedAllowed ? `; ustawienia ${NEWSLETTER_PROVIDER_LABELS[saved]} zostają zapisane` : ''}.
                    </span>
                  </p>
                )}
              </div>
            </SettingsCard>

            {selected === 'getresponse' ? (
              <GetResponseSettingsCard key="getresponse" active={saved === 'getresponse'} />
            ) : (
              <ResendNewsletterSettingsCard key="resend" active={saved === 'resend'} />
            )}
            <NewsletterDefaultsCard />
          </>
        )
      )}
    </Page>
  );
}
