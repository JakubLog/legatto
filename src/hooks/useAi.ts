import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { supabase } from '@/integrations/supabase/client';
import { SECRET_SETTINGS_STATUS_KEY, saveSecretSetting } from '@/hooks/useSecretSettings';
import { readHttpError } from '@/hooks/usePoliAI';
import {
  AI_PROVIDERS,
  AI_PROVIDER_SECRET,
  AI_PROVIDER_SETTING,
  DEFAULT_AI_PROVIDER,
  isAiProvider,
  type AiProviderId,
} from '@/lib/integration-providers';

// ============================================================================
// AI - dostawca (Anthropic / Mistral), klucz i model dla PoliAI (/api/poliai). Operator instancji
// może je ustawić w env (AI_PROVIDER, AI_API_KEY, AI_MODEL) - wtedy mają pierwszeństwo przed panelem.
// ============================================================================

/** Błąd z /api/poliai; `code` (np. AI_NOT_CONFIGURED, AI_NO_CREDITS) pozwala UI reagować konkretnie. */
export class AiError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'AiError';
  }
}

/** Dostawca / klucz / model ustawione przez operatora w env - panel ich nie zmienia. */
const OperatorManagedSchema = z.object({ provider: z.boolean(), key: z.boolean(), model: z.boolean() });

const AiProviderSchema = z.enum(AI_PROVIDERS);

const AiConnectionSchema = z.union([
  z.object({
    ok: z.literal(true),
    provider: AiProviderSchema,
    model: z.string(),
    model_available: z.boolean(),
    models: z.array(z.object({ id: z.string(), display_name: z.string() })),
    operator_managed: OperatorManagedSchema,
  }),
  // Np. brak klucza (AI_NOT_CONFIGURED) albo dostawca spoza instancji (AI_PROVIDER_UNAVAILABLE).
  z.object({
    ok: z.literal(false),
    provider: AiProviderSchema.nullable(),
    status: z.number(),
    code: z.string(),
    error: z.string(),
    operator_managed: OperatorManagedSchema,
  }),
]);
export type AiConnection = z.infer<typeof AiConnectionSchema>;

const SESSION_EXPIRED = 'Sesja wygasła. Zaloguj się ponownie.';

const AI_CONNECTION_KEY = ['ai-connection'] as const;
const AI_SETTINGS_KEY = ['ai-settings'] as const;

/** `POST /api/poliai?op=connection`; po 401 odświeża sesję raz (jak `useBudgetReports`). */
async function requestAiConnection(): Promise<AiConnection> {
  let refreshed = false;
  for (;;) {
    const { data } = refreshed ? await supabase.auth.refreshSession() : await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new AiError(SESSION_EXPIRED);
    const res = await fetch('/api/poliai?op=connection', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401 && !refreshed) {
      refreshed = true;
      continue;
    }
    if (!res.ok) {
      const { message, code } = await readHttpError(res);
      throw new AiError(message, code);
    }
    const parsed = AiConnectionSchema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new AiError('Niepoprawna odpowiedź usługi AI');
    return parsed.data;
  }
}

/** Weryfikacja klucza u aktywnego dostawcy + lista modeli (tylko Poseł i Administrator). */
export function useAiConnection() {
  return useQuery<AiConnection>({
    queryKey: AI_CONNECTION_KEY,
    queryFn: requestAiConnection,
    staleTime: 60_000,
    retry: false,
  });
}

export interface AiSettings {
  /** Dostawca wybrany w panelu (brak wyboru = DEFAULT_AI_PROVIDER). */
  provider: AiProviderId;
  /** Model aktywnego dostawcy; pusty string = model domyślny dostawcy (wybiera serwer). */
  model: string;
}

export interface AiSettingsUpdate {
  /** Nowy aktywny dostawca; undefined = bez zmian. Zmiana czyści model (modele są per dostawca). */
  provider?: AiProviderId;
  /** undefined = bez zmian (np. model ustawia operator); pusty string = model domyślny dostawcy. */
  model?: string;
  /** Klucz API dostawcy `key.provider`; pusty string / null usuwa klucz. */
  key?: { provider: AiProviderId; value: string | null };
}

const AI_MODEL_SETTING = 'ai_model';

/** Niesekretne ustawienia AI z app_settings - RLS: tylko Poseł (aal2). Klucze API: useSecretSettingsStatus. */
export function useAiSettings() {
  return useQuery<AiSettings>({
    queryKey: AI_SETTINGS_KEY,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('app_settings')
        .select('key, value')
        .in('key', [AI_PROVIDER_SETTING, AI_MODEL_SETTING]);
      if (error) throw error;
      const provider = data?.find((row) => row.key === AI_PROVIDER_SETTING)?.value;
      const model = data?.find((row) => row.key === AI_MODEL_SETTING)?.value;
      return {
        provider: isAiProvider(provider) ? provider : DEFAULT_AI_PROVIDER,
        model: typeof model === 'string' ? model : '',
      };
    },
    staleTime: 5 * 60_000,
  });
}

async function upsertSetting(key: string, value: string): Promise<void> {
  const { error } = await supabase.from('app_settings').upsert({ key, value }, { onConflict: 'key' });
  if (error) throw error;
}

export function useUpdateAiSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (update: AiSettingsUpdate) => {
      // Klucz najpierw: gdy zapis klucza się nie uda, dostawca zostaje bez zmian.
      if (update.key) await saveSecretSetting(AI_PROVIDER_SECRET[update.key.provider], update.key.value);
      if (update.provider !== undefined) {
        // Jedno żądanie: dostawca bez wyczyszczenia modelu wysłałby model poprzedniego dostawcy.
        const { error } = await supabase.from('app_settings').upsert(
          [
            { key: AI_PROVIDER_SETTING, value: update.provider },
            { key: AI_MODEL_SETTING, value: '' },
          ],
          { onConflict: 'key' },
        );
        if (error) throw error;
      } else if (update.model !== undefined) {
        await upsertSetting(AI_MODEL_SETTING, update.model.trim());
      }
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: AI_SETTINGS_KEY });
      qc.invalidateQueries({ queryKey: SECRET_SETTINGS_STATUS_KEY });
      qc.invalidateQueries({ queryKey: AI_CONNECTION_KEY });
    },
  });
}
