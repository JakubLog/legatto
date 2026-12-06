// Adapter API zgodnego z OpenAI Chat Completions (POST {baseUrl}/chat/completions, GET {baseUrl}/models,
// naglowek Authorization: Bearer). Dostawca = preset (adres, modele domyslne, limity, format ID
// wywolan narzedzi, filtr listy modeli, kody bledow) - kolejny dostawca to jeden wpis w providers/index.ts.
//
// Tlumaczenie formatu wewnetrznego (bloki w stylu Anthropic):
// - system: stala czesc + kontekst jako jedna wiadomosc `system`,
// - asystent: tekst -> `content`, tool_use -> `tool_calls` (arguments = JSON), thinking/redacted_thinking
//   pomijane (podpis i tresc myslenia sa wlasnoscia dostawcy, ktory je wygenerowal),
// - uzytkownik: tool_result -> osobne wiadomosci `role: tool` z `tool_call_id` (przed reszta tresci),
//   obraz -> `image_url` z data URI, tekst -> `content`,
// - odpowiedz: `delta.content` (tekst albo lista chunkow text/thinking) i `delta.tool_calls[i]` -> te same
//   StreamEvent co u Anthropic; myslenie modelu (chunk `thinking`) zapisujemy jako blok thinking bez
//   podpisu - adapter Anthropic takie bloki pomija.

import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { AiProviderId } from '../../../../src/lib/integration-providers.js';
import type { ApiBlock, ModelBlock, ModelMessage } from '../conversation.js';
import { errorMessageOf, forEachSseEvent } from './http.js';
import {
  AiProviderError,
  type ChatRequest,
  type ForcedToolRequest,
  type LlmProvider,
  type ModelInfo,
  type ModelResponse,
  type OcrRequest,
  type StreamEvent,
  type StructuredRequest,
  type StructuredResult,
  type TextRequest,
  type ToolSpec,
} from './types.js';

const ListedModel = z.object({
  id: z.string(),
  name: z.string().nullable().optional(),
  aliases: z.array(z.string()).nullable().optional(),
  archived: z.boolean().nullable().optional(),
  capabilities: z
    .object({
      completion_chat: z.boolean().nullable().optional(),
      function_calling: z.boolean().nullable().optional(),
      vision: z.boolean().nullable().optional(),
    })
    .nullable()
    .optional(),
});
export type ListedModel = z.infer<typeof ListedModel>;

export interface OpenAiCompatiblePreset {
  id: AiProviderId;
  /** Nazwa dostawcy w komunikatach bledow. */
  label: string;
  /** Adres bazowy API, np. https://api.mistral.ai/v1 (bez ukosnika na koncu). */
  baseUrl: string;
  defaultModel: string;
  defaultFastModel: string;
  contextWindowTokens: number;
  imageBudget: { count: number; bytes: number };
  /** Wymagana dlugosc ID wywolan narzedzi ([a-zA-Z0-9]); null = API przyjmuje dowolne ID. */
  toolCallIdLength: number | null;
  /** Model z GET /models nadaje sie do czatu PoliAI (czat + wywolania narzedzi). */
  isChatModel(model: ListedModel): boolean;
  /** Kody bledow dostawcy (pole `code`): nieznany model i wejscie dluzsze niz okno kontekstu. */
  errorCodes: { modelNotFound: string[]; tooLong: string[] };
}

// ---- ID wywolan narzedzi ----

const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function alphanumericId(bytes: Uint8Array, length: number): string {
  let id = '';
  for (let i = 0; i < length; i++) id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return id;
}

/**
 * Mapowanie ID wywolan narzedzi: wewnetrzne (np. `toolu_...` z czesci rozmowy prowadzonej u Anthropic)
 * <-> ID w formacie dostawcy. ID juz poprawne przechodzi bez zmian, inne dostaje deterministyczny skrot
 * SHA-256 - przy kazdym zadaniu ten sam, wiec zmiana dostawcy w trakcie rozmowy dziala. Kolizja (dwa ID
 * z tym samym skrotem) = kolejna proba z licznikiem. Odpowiedz dostawcy wraca do ID wewnetrznych.
 */
export class ToolCallIdMap {
  private readonly providerIds = new Map<string, string>();
  private readonly internalIds = new Map<string, string>();
  private readonly valid: RegExp | null;

  constructor(private readonly length: number | null) {
    this.valid = length === null ? null : new RegExp(`^[a-zA-Z0-9]{${length}}$`);
  }

  toProvider(internal: string): string {
    if (this.length === null || this.valid === null) return internal;
    const known = this.providerIds.get(internal);
    if (known) return known;
    let candidate = this.valid.test(internal) ? internal : '';
    for (let attempt = 0; !candidate || this.internalIds.has(candidate); attempt++) {
      candidate = alphanumericId(createHash('sha256').update(`${internal}:${attempt}`).digest(), this.length);
    }
    this.providerIds.set(internal, candidate);
    this.internalIds.set(candidate, internal);
    return candidate;
  }

  /** ID z odpowiedzi dostawcy; brak ID = nowe losowe (poprawne tez dla Anthropic i formatu dostawcy). */
  toInternal(providerId: string | null | undefined): string {
    if (!providerId) return alphanumericId(randomBytes(this.length ?? 24), this.length ?? 24);
    return this.internalIds.get(providerId) ?? providerId;
  }
}

// ---- Wiadomosci ----

type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
interface ProviderToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ContentPart[] }
  | { role: 'assistant'; content: string; tool_calls?: ProviderToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

/** Wiadomosci w formacie Chat Completions z systemu i wejscia modelu (bloki wewnetrzne). */
export function toChatMessages(system: string, messages: ModelMessage[], ids: ToolCallIdMap): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    const blocks: ModelBlock[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    if (m.role === 'assistant') {
      const text = blocks.flatMap((b) => (b.type === 'text' && b.text ? [b.text] : [])).join('\n\n');
      const toolCalls = blocks.flatMap((b): ProviderToolCall[] =>
        b.type === 'tool_use'
          ? [{ id: ids.toProvider(b.id), type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input) } }]
          : [],
      );
      // Wiadomosc z samym mysleniem nie ma odpowiednika w Chat Completions.
      if (!text && toolCalls.length === 0) continue;
      out.push({ role: 'assistant', content: text, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) });
      continue;
    }
    for (const b of blocks) {
      if (b.type === 'tool_result') out.push({ role: 'tool', tool_call_id: ids.toProvider(b.tool_use_id), content: b.content });
    }
    const parts = blocks.flatMap((b): ContentPart[] => {
      if (b.type === 'text') return b.text ? [{ type: 'text', text: b.text }] : [];
      if (b.type === 'image') {
        return [{ type: 'image_url', image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } }];
      }
      return [];
    });
    if (parts.length === 0) continue;
    // Sasiednie wiadomosci uzytkownika (np. po pominieciu wiadomosci asystenta z samym mysleniem) laczymy w jedna.
    const prev = out[out.length - 1];
    const merged: ContentPart[] =
      prev.role !== 'user' ? parts : [...(typeof prev.content === 'string' ? [{ type: 'text' as const, text: prev.content }] : prev.content), ...parts];
    // Sam tekst jako string (jak w zwyklym czacie), obrazy wymuszaja liste czesci.
    const content = merged.every((p) => p.type === 'text') ? merged.map((p) => (p.type === 'text' ? p.text : '')).join('\n\n') : merged;
    if (prev.role === 'user') prev.content = content;
    else out.push({ role: 'user', content });
  }
  return out;
}

const toolDefinition = (t: ToolSpec) => ({
  type: 'function',
  function: { name: t.name, description: t.description, parameters: t.input_schema },
});

// ---- Odpowiedzi ----

const ThinkingContent = z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() }))]);
const ContentChunk = z.object({ type: z.string(), text: z.string().optional(), thinking: ThinkingContent.optional() });
const Content = z.union([z.string(), z.array(ContentChunk)]).nullable().optional();
const Arguments = z.union([z.string(), z.record(z.string(), z.unknown())]).nullable().optional();
const ToolCallFragment = z.object({
  index: z.number().int().nonnegative().nullable().optional(),
  id: z.string().nullable().optional(),
  function: z.object({ name: z.string().nullable().optional(), arguments: Arguments }).nullable().optional(),
});
const StreamChunk = z.object({
  choices: z
    .array(
      z.object({
        delta: z.object({ content: Content, tool_calls: z.array(ToolCallFragment).nullable().optional() }).nullable().optional(),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .nullable()
    .optional(),
  usage: z.object({ prompt_tokens: z.number() }).nullable().optional(),
});
const CompletionResponse = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ content: Content, tool_calls: z.array(ToolCallFragment).nullable().optional() }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
});

type Piece = { kind: 'text' | 'thinking'; text: string };

/** Przyrosty tekstu i myslenia z `content` (string albo lista chunkow). */
function piecesOf(content: z.infer<typeof Content>): Piece[] {
  if (!content) return [];
  if (typeof content === 'string') return [{ kind: 'text', text: content }];
  return content.flatMap((c): Piece[] => {
    if (c.type === 'text' && c.text) return [{ kind: 'text', text: c.text }];
    if (c.type !== 'thinking' || !c.thinking) return [];
    const text = typeof c.thinking === 'string' ? c.thinking : c.thinking.map((t) => t.text ?? '').join('');
    return text ? [{ kind: 'thinking', text }] : [];
  });
}

function textOf(content: z.infer<typeof Content>): string {
  return piecesOf(content)
    .filter((p) => p.kind === 'text')
    .map((p) => p.text)
    .join('');
}

function parseArguments(args: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof args !== 'string') return args;
  // Ucieta odpowiedz (max_tokens) moze zostawic niepelny JSON - wtedy pusty input.
  try {
    const parsed: unknown = args.trim() ? JSON.parse(args) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const STOP_REASONS: Record<string, string> = {
  stop: 'end_turn',
  tool_calls: 'tool_use',
  length: 'max_tokens',
  model_length: 'max_tokens',
};

type Draft =
  | { type: 'text' | 'thinking'; text: string }
  | { type: 'tool_use'; id: string; providerId: string; name: string; args: string | Record<string, unknown> };

/**
 * Sklada odpowiedz z chunkow strumienia. Indeks bloku w strumieniu = indeks w `content` (jak u
 * Anthropic). Fragmenty wywolan narzedzi lacza sie po `index`; fragment z innym `id` niz biezace
 * wywolanie pod tym indeksem zaczyna nowe (dostawcy, ktorzy wysylaja kazde wywolanie z indeksem 0).
 */
export class ChatStreamAssembler {
  private readonly drafts: Draft[] = [];
  private readonly toolSlots = new Map<number, number>();
  private open: number | null = null;
  private finishReason: string | null = null;
  private inputTokens = 0;

  constructor(
    private readonly ids: ToolCallIdMap,
    private readonly onEvent: (e: StreamEvent) => void,
  ) {}

  push(raw: unknown): void {
    const chunk = StreamChunk.parse(raw);
    if (chunk.usage) this.inputTokens = chunk.usage.prompt_tokens;
    for (const choice of chunk.choices ?? []) {
      for (const piece of piecesOf(choice.delta?.content)) this.appendPiece(piece);
      for (const fragment of choice.delta?.tool_calls ?? []) this.appendToolCall(fragment);
      if (choice.finish_reason) this.finishReason = choice.finish_reason;
    }
  }

  private appendPiece(piece: Piece): void {
    let index = this.open;
    if (index === null || this.drafts[index].type !== piece.kind) {
      index = this.drafts.push({ type: piece.kind, text: '' }) - 1;
      this.open = index;
      this.onEvent({ type: 'block_start', index, block: { type: piece.kind } });
    }
    const draft = this.drafts[index];
    if (draft.type !== 'tool_use') draft.text += piece.text;
    this.onEvent({ type: 'block_delta', index, text: piece.text });
  }

  private appendToolCall(fragment: z.infer<typeof ToolCallFragment>): void {
    const slot = fragment.index ?? 0;
    const current = this.toolSlots.get(slot);
    const draft = current === undefined ? undefined : this.drafts[current];
    if (draft?.type !== 'tool_use' || (fragment.id && draft.providerId && fragment.id !== draft.providerId)) {
      const id = this.ids.toInternal(fragment.id);
      const name = fragment.function?.name ?? '';
      const index = this.drafts.push({ type: 'tool_use', id, providerId: fragment.id ?? '', name, args: fragment.function?.arguments ?? '' }) - 1;
      this.toolSlots.set(slot, index);
      this.open = null;
      this.onEvent({ type: 'block_start', index, block: { type: 'tool_use', id, name } });
      return;
    }
    if (fragment.function?.name && !draft.name) draft.name = fragment.function.name;
    const args = fragment.function?.arguments;
    if (typeof args === 'string' && typeof draft.args === 'string') draft.args += args;
    else if (args) draft.args = args;
  }

  finish(): ModelResponse {
    const content = this.drafts.flatMap((d): ApiBlock[] => {
      if (d.type === 'tool_use') return [{ type: 'tool_use', id: d.id, name: d.name, input: parseArguments(d.args) }];
      if (!d.text) return [];
      return [d.type === 'text' ? { type: 'text', text: d.text } : { type: 'thinking', thinking: d.text, signature: '' }];
    });
    const reason = this.finishReason ?? 'stop';
    const hasToolUse = content.some((b) => b.type === 'tool_use');
    // Czesc dostawcow konczy wywolania narzedzi powodem `stop` - petla PoliAI potrzebuje `tool_use`.
    const stopReason = hasToolUse && (reason === 'stop' || reason === 'tool_calls') ? 'tool_use' : (STOP_REASONS[reason] ?? reason);
    return { content, stopReason, inputTokens: this.inputTokens };
  }
}

// ---- Dostawca ----

export function openAiCompatibleProvider(preset: OpenAiCompatiblePreset): LlmProvider {
  const chatUrl = `${preset.baseUrl}/chat/completions`;

  function describeError(status: number, rawMessage: string): AiProviderError {
    const message = rawMessage.toLowerCase();
    const code = /\(code (\w+)\)$/.exec(rawMessage)?.[1] ?? '';
    const { label } = preset;
    if (status === 401) return new AiProviderError(status, 'AI_KEY_INVALID', `Klucz API ${label} jest nieprawidłowy lub został usunięty.`);
    if (status === 402) {
      return new AiProviderError(
        status,
        'AI_NO_CREDITS',
        `Brak środków lub wyczerpany budżet API na koncie ${label}. Sprawdź rozliczenia w konsoli dostawcy.`,
      );
    }
    if (status === 403) return new AiProviderError(status, 'AI_KEY_FORBIDDEN', `Klucz API ${label} nie ma dostępu do tego zasobu.`);
    if (status === 404 || preset.errorCodes.modelNotFound.includes(code) || message.includes('invalid model')) {
      return new AiProviderError(
        status,
        'AI_MODEL_NOT_FOUND',
        `Wybrany model ${label} nie jest dostępny. Zmień model w ustawieniach AI.`,
      );
    }
    if (
      preset.errorCodes.tooLong.includes(code) ||
      message.includes('context length') ||
      message.includes('context window') ||
      message.includes('too large for model')
    ) {
      return new AiProviderError(status, 'POLIAI_TOO_LONG', 'Rozmowa jest za długa dla modelu. Zacznij nową rozmowę.');
    }
    if (status === 429) return new AiProviderError(status, 'AI_RATE_LIMIT', `Przekroczono limit zapytań do ${label}. Spróbuj za chwilę.`);
    // 422 (walidacja zadania) i 5xx - ogolny komunikat; szczegoly tylko w kodzie w logu.
    return new AiProviderError(status, 'AI_UPSTREAM', 'Usługa AI jest tymczasowo niedostępna. Spróbuj ponownie za chwilę.');
  }

  async function post(apiKey: string, body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    const res = await fetch(chatUrl, {
      method: 'POST',
      signal,
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: body.stream ? 'text/event-stream' : 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok && (!body.stream || res.body)) return res;
    // Bez body w logu: komunikat walidacji potrafi cytowac fragment rozmowy.
    const err = describeError(res.status, errorMessageOf(await res.text().catch(() => '')));
    console.error(`[poliai] ${preset.id} API error`, res.status, err.code);
    throw err;
  }

  async function complete(apiKey: string, body: Record<string, unknown>, signal: AbortSignal) {
    const res = await post(apiKey, body, signal);
    return CompletionResponse.parse(await res.json()).choices[0];
  }

  /** Strumien zdarzen; blad w trakcie strumienia (obiekt bez `choices` z komunikatem) = AiProviderError. */
  async function stream(apiKey: string, body: Record<string, unknown>, signal: AbortSignal, handle: (raw: unknown) => void) {
    const res = await post(apiKey, { ...body, stream: true }, signal);
    await forEachSseEvent(res.body as ReadableStream<Uint8Array>, (raw) => {
      if (raw && typeof raw === 'object' && !('choices' in raw) && ('error' in raw || 'message' in raw || 'detail' in raw)) {
        const err = describeError(500, errorMessageOf(JSON.stringify(raw)));
        console.error(`[poliai] ${preset.id} stream error`, err.code);
        throw err;
      }
      handle(raw);
    });
  }

  async function streamChat(req: ChatRequest, onEvent: (e: StreamEvent) => void): Promise<ModelResponse> {
    const ids = new ToolCallIdMap(preset.toolCallIdLength);
    const assembler = new ChatStreamAssembler(ids, onEvent);
    await stream(
      req.apiKey,
      {
        model: req.model,
        max_tokens: req.maxTokens,
        messages: toChatMessages(`${req.system.stable}\n\n${req.system.context}`, req.messages, ids),
        ...(req.tools.length > 0 ? { tools: req.tools.map(toolDefinition) } : {}),
      },
      req.signal,
      (raw) => assembler.push(raw),
    );
    const response = assembler.finish();
    if (response.stopReason === 'error') throw describeError(500, '');
    return response;
  }

  async function streamIntro(req: TextRequest, onDelta: (text: string) => void): Promise<string> {
    let text = '';
    await stream(
      req.apiKey,
      {
        model: req.model,
        max_tokens: 200,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.prompt },
        ],
      },
      req.signal,
      (raw) => {
        for (const choice of StreamChunk.parse(raw).choices ?? []) {
          const delta = textOf(choice.delta?.content);
          if (!delta) continue;
          text += delta;
          onDelta(delta);
        }
      },
    );
    return text;
  }

  async function forcedToolCall(req: ForcedToolRequest): Promise<unknown> {
    const choice = await complete(
      req.apiKey,
      {
        model: req.model,
        max_tokens: req.maxTokens,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.prompt },
        ],
        tools: [toolDefinition(req.tool)],
        tool_choice: { type: 'function', function: { name: req.tool.name } },
      },
      req.signal,
    );
    const call = choice.message.tool_calls?.find((c) => c.function?.name === req.tool.name);
    return call?.function?.arguments ? parseArguments(call.function.arguments) : undefined;
  }

  /** JSON wg schematu (`response_format: json_schema`, strict). Wysilek myslenia = domyslny modelu. */
  async function structuredOutput(req: StructuredRequest): Promise<StructuredResult> {
    const choice = await complete(
      req.apiKey,
      {
        model: req.model,
        max_tokens: req.maxTokens,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.prompt },
        ],
        response_format: { type: 'json_schema', json_schema: { name: req.schemaName, schema: req.schema, strict: true } },
      },
      req.signal,
    );
    const text = textOf(choice.message.content);
    let value: unknown = null;
    try {
      value = text ? JSON.parse(text) : null;
    } catch {
      value = null;
    }
    const reason = choice.finish_reason ?? null;
    return { value, stopReason: reason === null ? null : (STOP_REASONS[reason] ?? reason) };
  }

  async function ocrImage(req: OcrRequest): Promise<string> {
    const choice = await complete(
      req.apiKey,
      {
        model: req.model,
        max_tokens: req.maxTokens,
        messages: [
          { role: 'system', content: req.system },
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: `data:${req.image.mediaType};base64,${req.image.data}` } },
              { type: 'text', text: 'Przepisz tekst z tego obrazu.' },
            ],
          },
        ],
      },
      req.signal,
    );
    return textOf(choice.message.content).trim();
  }

  async function listModels(apiKey: string, signal: AbortSignal): Promise<ModelInfo[]> {
    const res = await fetch(`${preset.baseUrl}/models`, { signal, headers: { authorization: `Bearer ${apiKey}` } });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) throw describeError(res.status, errorMessageOf(JSON.stringify(body)));
    const list = z.object({ data: z.array(z.unknown()) }).safeParse(body);
    if (!list.success) return [];
    const chat = list.data.data.flatMap((raw) => {
      const model = ListedModel.safeParse(raw);
      return model.success && preset.isChatModel(model.data) ? [model.data] : [];
    });
    // Aliasy (np. mistral-large-latest) tez sa poprawna wartoscia ai_model - po modelach glownych.
    const models = new Map<string, ModelInfo>();
    for (const m of chat) if (!models.has(m.id)) models.set(m.id, { id: m.id, display_name: m.name || m.id });
    for (const m of chat) {
      for (const alias of m.aliases ?? []) if (!models.has(alias)) models.set(alias, { id: alias, display_name: alias });
    }
    return [...models.values()];
  }

  return {
    id: preset.id,
    defaultModel: preset.defaultModel,
    defaultFastModel: preset.defaultFastModel,
    contextWindowTokens: preset.contextWindowTokens,
    imageBudget: preset.imageBudget,
    streamChat,
    streamIntro,
    forcedToolCall,
    structuredOutput,
    ocrImage,
    listModels,
    describeError,
  };
}
