import { Sparkles } from 'lucide-react';

import { Page, PageHeader } from '@/components/layout/Page';
import { BackToIntegrations } from '@/components/admin/BackToIntegrations';
import { AiSettingsCard } from '@/components/admin/AiSettingsCard';
import { useAiConnection } from '@/hooks/useAi';
import { useMpForms } from '@/hooks/useMpForms';

export default function IntegracjeAi() {
  const mp = useMpForms();
  // To samo zapytanie co w AiSettingsCard (wspólny cache) - bez dodatkowego żądania.
  const operatorKey = useAiConnection().data?.operator_managed.key === true;
  return (
    <Page narrow>
      <BackToIntegrations />
      <PageHeader
        icon={Sparkles}
        title="AI"
        description={
          operatorKey
            ? 'Funkcje AI w systemie korzystają z dostawcy i klucza API ustawionych przez operatora instancji.'
            : `Funkcje AI w systemie korzystają z konta API dostawcy wybranego przez ${mp.accusative}: kredytów planu Claude Max (Anthropic) albo konta Mistral AI z przetwarzaniem danych w UE.`
        }
      />

      <AiSettingsCard />
    </Page>
  );
}
