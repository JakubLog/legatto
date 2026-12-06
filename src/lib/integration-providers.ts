// Dostawcy integracji wybieranych w panelu (Integracje → AI, Integracje → Newsletter).
// Bez zależności: importują go SPA, api/ (instance.ts, PoliAI, MCP) i server/ (runtime-config).
//
// Którzy dostawcy są dostępni na instancji, decyduje operator (AI_PROVIDERS, NEWSLETTER_PROVIDERS;
// na VPS = dostawcy zatwierdzeni w konsoli biura, bo tylko ich hosty przepuszcza egress).
// Którego dostawcę używa biuro, wybiera Poseł w panelu (app_settings: ai_provider, newsletter_provider).

export const AI_PROVIDERS = ['anthropic', 'mistral'] as const;
export type AiProviderId = (typeof AI_PROVIDERS)[number];

export const NEWSLETTER_PROVIDERS = ['getresponse', 'resend'] as const;
export type NewsletterProviderId = (typeof NEWSLETTER_PROVIDERS)[number];

/** Dostawca przy braku wyboru w panelu (instancje sprzed wyboru dostawcy). */
export const DEFAULT_AI_PROVIDER: AiProviderId = 'anthropic';
export const DEFAULT_NEWSLETTER_PROVIDER: NewsletterProviderId = 'getresponse';

/** Klucze app_settings z wyborem dostawcy (jsonb string). */
export const AI_PROVIDER_SETTING = 'ai_provider';
export const NEWSLETTER_PROVIDER_SETTING = 'newsletter_provider';

export const AI_PROVIDER_LABELS: Record<AiProviderId, string> = {
  anthropic: 'Anthropic (Claude)',
  mistral: 'Mistral AI',
};

export const NEWSLETTER_PROVIDER_LABELS: Record<NewsletterProviderId, string> = {
  getresponse: 'GetResponse',
  resend: 'Resend',
};

/** Sekret (Vault, set_secret_setting) z kluczem API dostawcy. */
export const AI_PROVIDER_SECRET = {
  anthropic: 'anthropic_api_key',
  mistral: 'mistral_api_key',
} as const satisfies Record<AiProviderId, string>;

export const NEWSLETTER_PROVIDER_SECRET = {
  getresponse: 'getresponse_api_key',
  resend: 'newsletter_resend_api_key',
} as const satisfies Record<NewsletterProviderId, string>;

/**
 * Wszystkie klucze API instancji w Vault. Ta sama lista co public.secret_setting_keys() w bazie
 * (migracja 20261206100000_integration_providers.sql) - zmiana wymaga obu miejsc.
 */
export const SECRET_SETTING_KEYS = [
  AI_PROVIDER_SECRET.anthropic,
  AI_PROVIDER_SECRET.mistral,
  NEWSLETTER_PROVIDER_SECRET.getresponse,
  NEWSLETTER_PROVIDER_SECRET.resend,
  'resend_api_key',
] as const;
export type SecretSettingKey = (typeof SECRET_SETTING_KEYS)[number];

export function isAiProvider(value: unknown): value is AiProviderId {
  return typeof value === 'string' && (AI_PROVIDERS as readonly string[]).includes(value);
}

export function isNewsletterProvider(value: unknown): value is NewsletterProviderId {
  return typeof value === 'string' && (NEWSLETTER_PROVIDERS as readonly string[]).includes(value);
}
