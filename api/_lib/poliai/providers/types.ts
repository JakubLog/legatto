// Wspolny interfejs dostawcy LLM dla PoliAI (czat, wstep, przyciski, pamiec, raport budzetu, OCR).
// Formatem wewnetrznym sa bloki z conversation.ts (styl Anthropic Messages: text, thinking,
// redacted_thinking, tool_use, tool_result, image) - adapter tlumaczy je na API dostawcy i z powrotem.
// Strumien do przegladarki (StreamEvent) jest ten sam dla kazdego dostawcy.

import type { AiProviderId } from '../../../../src/lib/integration-providers.js';
import type { ApiBlock, ImageMediaType, ModelMessage } from '../conversation.js';

/** Narzedzie modelu: nazwa, opis i JSON Schema wejscia. */
export interface ToolSpec {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export type StreamEvent =
  | { type: 'block_start'; index: number; block: { type: 'thinking' | 'text' | 'tool_use'; id?: string; name?: string } }
  | { type: 'block_delta'; index: number; text: string };

export interface ModelResponse {
  content: ApiBlock[];
  /** Powod konca w nazewnictwie wewnetrznym: end_turn, tool_use, max_tokens (inne bez zmian). */
  stopReason: string;
  /** Rozmiar wejscia (z cache) - podstawa decyzji o kompresji kontekstu. */
  inputTokens: number;
}

export interface ChatRequest {
  apiKey: string;
  model: string;
  system: { stable: string; context: string };
  tools: ToolSpec[];
  messages: ModelMessage[];
  maxTokens: number;
  signal: AbortSignal;
}

export interface TextRequest {
  apiKey: string;
  model: string;
  system: string;
  prompt: string;
  signal: AbortSignal;
}

export interface ForcedToolRequest extends TextRequest {
  maxTokens: number;
  tool: ToolSpec;
}

export interface StructuredRequest extends TextRequest {
  maxTokens: number;
  /** Nazwa schematu (wymagana przez API zgodne z OpenAI). */
  schemaName: string;
  /** JSON Schema structured outputs: additionalProperties false, bez maxItems/minimum. */
  schema: Record<string, unknown>;
  effort: 'low' | 'medium' | 'high';
}

export interface StructuredResult {
  /** Sparsowany JSON odpowiedzi; null gdy brak tekstu albo niepoprawny JSON (np. ucieta odpowiedz). */
  value: unknown;
  stopReason: string | null;
}

export interface OcrRequest {
  apiKey: string;
  model: string;
  system: string;
  image: { mediaType: ImageMediaType; data: string };
  maxTokens: number;
  signal: AbortSignal;
}

export interface ModelInfo {
  id: string;
  display_name: string;
}

/** Wspolne kody bledow dostawcow AI (kontrakt Integracje -> AI i strumienia PoliAI). */
export type AiErrorCode =
  | 'AI_KEY_INVALID'
  | 'AI_KEY_FORBIDDEN'
  | 'AI_NO_CREDITS'
  | 'AI_MODEL_NOT_FOUND'
  | 'AI_RATE_LIMIT'
  | 'POLIAI_TOO_LONG'
  | 'AI_UPSTREAM';

/** Blad API dostawcy przetlumaczony na komunikat dla uzytkownika i wspolny kod. */
export class AiProviderError extends Error {
  readonly code: AiErrorCode;
  readonly status: number;
  constructor(status: number, code: AiErrorCode, message: string) {
    super(message);
    this.name = 'AiProviderError';
    this.status = status;
    this.code = code;
  }
}

export interface LlmProvider {
  id: AiProviderId;
  /** Domyslne modele, gdy nie ustawil ich operator (AI_MODEL, AI_FAST_MODEL) ani panel (ai_model). */
  defaultModel: string;
  /** Szybki model: wstep, przyciski kolejnych krokow, pamiec, kompresja kontekstu, OCR (wymaga wizji). */
  defaultFastModel: string;
  /** Okno kontekstu (tokeny) - prog kompresji rozmowy. */
  contextWindowTokens: number;
  /** Budzet obrazow stron zalacznikow w jednym wywolaniu modelu. */
  imageBudget: { count: number; bytes: number };

  /** Jedno wywolanie modelu z narzedziami i streamingiem. Zwraca zlozona wiadomosc i powod konca. */
  streamChat(req: ChatRequest, onEvent: (e: StreamEvent) => void): Promise<ModelResponse>;
  /** Krotki tekst bez narzedzi (wstep) - strumieniuje przyrosty, zwraca pelny tekst. */
  streamIntro(req: TextRequest, onDelta: (text: string) => void): Promise<string>;
  /** Wymuszone wywolanie jednego narzedzia; zwraca jego input (walidacja po stronie wolajacego). */
  forcedToolCall(req: ForcedToolRequest): Promise<unknown>;
  /** Odpowiedz jako JSON wg schematu. */
  structuredOutput(req: StructuredRequest): Promise<StructuredResult>;
  /** Odczyt tekstu z obrazu. */
  ocrImage(req: OcrRequest): Promise<string>;
  /** Weryfikuje klucz i zwraca modele czatu dostepne dla niego. Blad = AiProviderError. */
  listModels(apiKey: string, signal: AbortSignal): Promise<ModelInfo[]>;
  /** Tlumaczy status HTTP i komunikat dostawcy na AiProviderError. */
  describeError(status: number, rawMessage: string): AiProviderError;
}
