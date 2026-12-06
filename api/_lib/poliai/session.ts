// Wspolne dla zadan PoliAI (czat i przygotowanie zalacznikow): sesja Supabase (Bearer
// access_token, aal2, rola MCP), ustawienia AI (dostawca, klucz i modele: env operatora albo
// Integracje -> AI) oraz dzienne limity liczone z audytu (atomowo w RPC poliai_claim_daily_slot).

import type { VercelRequest } from '@vercel/node';
import { getAnonClient, getServiceClient } from '../supabase.js';
import { DbError, errorSummary } from '../log-safe.js';
import { isAal2Session } from '../jwt.js';
import { buildAuthContext, isMcpRole, loadAuthProfile, parseBearer, type McpAuthContext } from '../auth.js';
import { auditMetadata } from '../audit.js';
import { AI_DISABLED, allowedAiProviders, instanceFlags, operatorAi } from '../instance.js';
import {
  AI_PROVIDER_LABELS,
  AI_PROVIDER_SECRET,
  AI_PROVIDER_SETTING,
  DEFAULT_AI_PROVIDER,
  isAiProvider,
  type AiProviderId,
} from '../../../src/lib/integration-providers.js';
import { LLM_PROVIDERS } from './providers/index.js';
import type { LlmProvider } from './providers/types.js';
import { getSiteIdentity, mpForms } from '../siteIdentity.js';

export class HttpError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function authenticate(req: VercelRequest): Promise<McpAuthContext> {
  const token = parseBearer(req.headers.authorization);
  if (!token) throw new HttpError(401, 'Brak sesji');

  const { data, error } = await getAnonClient().auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, 'Nieprawidłowa lub wygasła sesja');
  if (!isAal2Session(token, data.user)) {
    throw new HttpError(403, 'Wymagana weryfikacja dwuetapowa (2FA)');
  }

  const profile = await loadAuthProfile(data.user.id);
  if (!profile?.is_active || !isMcpRole(profile.role)) {
    const mp = mpForms((await getSiteIdentity()).mp_gender);
    throw new HttpError(403, `PoliAI jest dostępne dla ${mp.genitive}, Administratora i Pracownika`);
  }
  return buildAuthContext(data.user.id, profile.role, profile, {
    channel: 'poliai',
    tokenId: null,
    userFullName: profile.full_name ?? '',
    scopes: [],
  });
}

export interface AiSettings {
  provider: AiProviderId;
  /** Adapter dostawcy (LLM_PROVIDERS[provider]). */
  llm: LlmProvider;
  apiKey: string;
  /** Glowny model: czat, raport budzetu. */
  model: string;
  /** Szybki model: wstep, przyciski, pamiec, kompresja kontekstu, OCR. */
  fastModel: string;
}

/** Blad konfiguracji AI (409) z dostawca, ktorego dotyczy (null = konfiguracja operatora niepoprawna). */
export class AiConfigError extends HttpError {
  readonly provider: AiProviderId | null;
  constructor(message: string, code: 'AI_NOT_CONFIGURED' | 'AI_PROVIDER_UNAVAILABLE', provider: AiProviderId | null) {
    super(409, message, code);
    this.provider = provider;
  }
}

async function loadVaultKey(key: string): Promise<string> {
  const { data, error } = await getServiceClient().rpc('service_get_secrets', { p_keys: [key] });
  if (error) throw new DbError(error, 'service_get_secrets');
  const secrets = (data ?? []) as { key: string; value: string }[];
  return secrets.find((row) => row.key === key)?.value.trim() ?? '';
}

/** Dostawca (brak / niepoprawny = domyslny) i model z Integracje -> AI. */
async function loadPanelSettings(): Promise<{ provider: AiProviderId; model: string }> {
  const { data, error } = await getServiceClient()
    .from('app_settings')
    .select('key, value')
    .in('key', [AI_PROVIDER_SETTING, 'ai_model']);
  if (error) throw new DbError(error, 'app_settings');
  const rows = (data ?? []) as { key: string; value: unknown }[];
  const provider = rows.find((r) => r.key === AI_PROVIDER_SETTING)?.value;
  const model = rows.find((r) => r.key === 'ai_model')?.value;
  return {
    provider: isAiProvider(provider) ? provider : DEFAULT_AI_PROVIDER,
    model: typeof model === 'string' ? model.trim() : '',
  };
}

/**
 * Dostawca, klucz i modele AI. Pierwszenstwo ma env operatora (AI_PROVIDER, AI_API_KEY, AI_MODEL,
 * AI_FAST_MODEL) - wtedy Vault / app_settings nie sa czytane, a model wybiera tylko operator (AI_MODEL
 * albo domyslny dostawcy; koszt idzie na jego konto). Inaczej dostawca z app_settings.ai_provider (brak =
 * anthropic), klucz z Vault (AI_PROVIDER_SECRET[dostawca]) i model z ai_model (pusty = domyslny dostawcy).
 * INSTANCE_AI != on = 404 AI_DISABLED (druga linia obrony za bramka handlera); niepoprawna konfiguracja
 * operatora i brak klucza = 409 AI_NOT_CONFIGURED; dostawca spoza AI_PROVIDERS = 409 AI_PROVIDER_UNAVAILABLE.
 */
export async function requireAiSettings(): Promise<AiSettings> {
  if (!instanceFlags().ai) throw new HttpError(AI_DISABLED.status, AI_DISABLED.error, AI_DISABLED.code);
  const operator = operatorAi();
  if (operator.misconfigured) {
    throw new AiConfigError(
      'AI nie jest skonfigurowane: dostawca AI ustawiony przez operatora instancji jest niedostępny. Skontaktuj się z operatorem.',
      'AI_NOT_CONFIGURED',
      null,
    );
  }
  if (operator.apiKey !== null && operator.provider !== null) {
    const llm = LLM_PROVIDERS[operator.provider];
    return {
      provider: operator.provider,
      llm,
      apiKey: operator.apiKey,
      model: operator.model ?? llm.defaultModel,
      fastModel: operator.fastModel ?? llm.defaultFastModel,
    };
  }

  const panel = await loadPanelSettings();
  const { provider } = panel;
  const label = AI_PROVIDER_LABELS[provider];
  if (!allowedAiProviders().includes(provider)) {
    throw new AiConfigError(
      `Dostawca AI ${label} jest niedostępny na tej instancji. Wybierz innego dostawcę w Integracje → AI.`,
      'AI_PROVIDER_UNAVAILABLE',
      provider,
    );
  }
  const apiKey = await loadVaultKey(AI_PROVIDER_SECRET[provider]);
  if (!apiKey) {
    const mp = mpForms((await getSiteIdentity()).mp_gender);
    throw new AiConfigError(
      `AI nie jest skonfigurowane. ${mp.nominative} lub Administrator musi dodać klucz API ${label} w Integracje → AI.`,
      'AI_NOT_CONFIGURED',
      provider,
    );
  }
  const llm = LLM_PROVIDERS[provider];
  // AI_MODEL / AI_FAST_MODEL bez klucza operatora dotycza tylko dostawcy operatora (modelProvider:
  // AI_PROVIDER albo anthropic) - model jednego dostawcy nie trafia do API innego.
  const operatorModels = operator.modelProvider === provider;
  return {
    provider,
    llm,
    apiKey,
    model: (operatorModels ? operator.model : null) ?? (panel.model || llm.defaultModel),
    fastModel: (operatorModels ? operator.fastModel : null) ?? llm.defaultFastModel,
  };
}

export interface DailyLimit {
  /** Akcja audytu liczona do limitu (i zapisywana przy kazdym zadaniu). */
  action: string;
  limit: number;
  code: string;
  /** Komunikat 429 dla uzytkownika. */
  message: string;
}

/**
 * Limit zadan na 24 h liczony z audit_log. RPC poliai_claim_daily_slot (migracja
 * 20261107950000) pod blokada per uzytkownik i akcja liczy wpisy i zapisuje nowy w jednej
 * transakcji, przed wlasciwa praca - rownolegle zadania nie przekrocza limitu. Blad RPC =
 * odmowa (fail-closed).
 */
export async function enforceDailyLimit(
  ctx: McpAuthContext,
  limit: DailyLimit,
  metadata: Record<string, unknown>,
): Promise<void> {
  const { data, error } = await getServiceClient().rpc('poliai_claim_daily_slot', {
    p_user_id: ctx.userId,
    p_action: limit.action,
    p_limit: limit.limit,
    p_metadata: auditMetadata(ctx, metadata),
  });
  if (error) {
    console.error('[poliai] daily limit claim error', errorSummary(error));
    throw new HttpError(500, 'Nie udało się sprawdzić dziennego limitu. Spróbuj ponownie.');
  }
  if (data !== true) throw new HttpError(429, limit.message, limit.code);
}
