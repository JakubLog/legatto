// Rejestr dostawcow LLM PoliAI (katalog: AI_PROVIDERS w src/lib/integration-providers.ts).
// Dostawca z API zgodnym z OpenAI Chat Completions = jeden preset openAiCompatibleProvider.

import type { AiProviderId } from '../../../../src/lib/integration-providers.js';
import { anthropicProvider } from './anthropic.js';
import { openAiCompatibleProvider } from './openai-compatible.js';
import type { LlmProvider } from './types.js';

export const LLM_PROVIDERS: Record<AiProviderId, LlmProvider> = {
  anthropic: anthropicProvider,
  mistral: openAiCompatibleProvider({
    id: 'mistral',
    label: 'Mistral AI',
    baseUrl: 'https://api.mistral.ai/v1',
    // Aliasy *-latest wskazuja biezace wersje (docs.mistral.ai/models); maly model ma wizje (OCR).
    defaultModel: 'mistral-large-latest',
    defaultFastModel: 'mistral-small-latest',
    // Zachowawczo: biezace modele maja 256k-1M, starsze dostepne w panelu 128k.
    contextWindowTokens: 128_000,
    // Chat Completions przyjmuje maks. 8 obrazow na zadanie (docs.mistral.ai, Vision - FAQ).
    imageBudget: { count: 8, bytes: 18 * 1024 * 1024 },
    // Mistral wymaga ID wywolan narzedzi z 9 znakow [a-zA-Z0-9].
    toolCallIdLength: 9,
    isChatModel: (m) => m.capabilities?.completion_chat === true && m.capabilities.function_calling === true && !m.archived,
    // Error glossary: 400 z kodem 1500 = nieznany model, 3059 = wejscie dluzsze niz okno kontekstu.
    errorCodes: { modelNotFound: ['1500'], tooLong: ['3059'] },
  }),
};
