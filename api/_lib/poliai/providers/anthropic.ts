// Adapter Anthropic Messages API: streaming SSE na fetch (bez SDK).
// Skladamy pelna wiadomosc asystenta z delt i przekazujemy przyrosty do UI przez onEvent.
// Format wewnetrzny rozmowy = format Anthropic, wiec wiadomosci ida prawie bez tlumaczenia.

import { z } from 'zod';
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
} from './types.js';

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_MODELS_URL = 'https://api.anthropic.com/v1/models?limit=100';
const ANTHROPIC_VERSION = '2023-06-01';

/** Tlumaczy blad Anthropic API na komunikat dla uzytkownika + kod do obslugi w UI. */
function describeError(status: number, rawMessage: string): AiProviderError {
  const message = rawMessage.toLowerCase();
  if (status === 401) return new AiProviderError(status, 'AI_KEY_INVALID', 'Klucz API Claude jest nieprawidłowy lub został usunięty.');
  if (status === 403) return new AiProviderError(status, 'AI_KEY_FORBIDDEN', 'Klucz API Claude nie ma dostępu do tego zasobu.');
  if (message.includes('credit balance')) {
    return new AiProviderError(
      status,
      'AI_NO_CREDITS',
      'Wyczerpano kredyty API w organizacji Claude Console. Kredyty z planu Max odnawiają się co miesiąc.',
    );
  }
  if (status === 404) {
    return new AiProviderError(status, 'AI_MODEL_NOT_FOUND', 'Wybrany model Claude nie jest dostępny. Zmień model w ustawieniach AI.');
  }
  if (status === 429) return new AiProviderError(status, 'AI_RATE_LIMIT', 'Przekroczono limit zapytań do Claude. Spróbuj za chwilę.');
  if (message.includes('prompt is too long') || message.includes('context window')) {
    return new AiProviderError(status, 'POLIAI_TOO_LONG', 'Rozmowa jest za długa dla modelu. Zacznij nową rozmowę.');
  }
  return new AiProviderError(status, 'AI_UPSTREAM', 'Usługa AI jest tymczasowo niedostępna. Spróbuj ponownie za chwilę.');
}

// Modele sprzed Claude 4.6 nie znaja adaptive thinking - tam reczny budzet (extended thinking).
const LEGACY_THINKING_MODEL = /(?:^|-)(?:3-[57]|4-[015])(?:-|$)|-4-\d{8}$/;

/**
 * Konfiguracja myslenia dla zadania czatu (wiadomosci juz po anthropicMessages).
 * Tryb reczny (`enabled`) wymaga, zeby ostatnia wiadomosc asystenta zadania z mysleniem zaczynala sie
 * od bloku thinking (docs Anthropic: Thinking with tool use). Petla narzedzi zaczeta u innego
 * dostawcy (zmiana dostawcy przy oczekujacym zatwierdzeniu) nie ma podpisanego myslenia - wtedy
 * kontynuujemy z `disabled` zamiast bledu 400 (modele trybu recznego przyjmuja `disabled`).
 * Tryb adaptive tego wymogu nie ma (przy niezgodnej historii API samo wylacza myslenie), a czesc
 * nowszych modeli odrzuca `disabled` - tam konfiguracja bez zmian.
 */
export function thinkingConfig(model: string, messages: ModelMessage[]): Record<string, unknown> {
  if (!LEGACY_THINKING_MODEL.test(model)) return { type: 'adaptive', display: 'summarized' };
  const last = messages[messages.length - 1];
  const continuesToolTurn =
    last?.role === 'user' && typeof last.content !== 'string' && last.content.some((b) => b.type === 'tool_result');
  const assistant = messages.findLast((m) => m.role === 'assistant');
  const first = assistant && typeof assistant.content !== 'string' ? assistant.content[0] : undefined;
  if (continuesToolTurn && first?.type !== 'thinking' && first?.type !== 'redacted_thinking') return { type: 'disabled' };
  return { type: 'enabled', budget_tokens: 4000 };
}

function headers(apiKey: string): Record<string, string> {
  return { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION, 'content-type': 'application/json' };
}

const ModelList = z.object({
  data: z.array(z.object({ id: z.string(), display_name: z.string().optional() })),
});

async function listModels(apiKey: string, signal: AbortSignal): Promise<ModelInfo[]> {
  const res = await fetch(ANTHROPIC_MODELS_URL, {
    signal,
    headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw describeError(res.status, errorMessageOf(JSON.stringify(body)));
  const list = ModelList.safeParse(body);
  return list.success ? list.data.data.map((m) => ({ id: m.id, display_name: m.display_name ?? m.id })) : [];
}

interface DraftBlock {
  type: 'text' | 'thinking' | 'redacted_thinking' | 'tool_use';
  text: string;
  signature: string;
  data: string;
  id: string;
  name: string;
  json: string;
}

// Zdarzenia strumienia Anthropic - tylko pola, z ktorych korzystamy.
const EventType = z.object({ type: z.string() });
const DraftBlockType = z.enum(['text', 'thinking', 'redacted_thinking', 'tool_use']);
const BlockStart = z.object({
  index: z.number().int().nonnegative(),
  content_block: z.object({
    type: z.string(),
    text: z.string().optional(),
    thinking: z.string().optional(),
    signature: z.string().optional(),
    data: z.string().optional(),
    id: z.string().optional(),
    name: z.string().optional(),
  }),
});
const BlockDelta = z.object({
  index: z.number().int().nonnegative(),
  delta: z.object({
    type: z.string(),
    text: z.string().optional(),
    thinking: z.string().optional(),
    signature: z.string().optional(),
    partial_json: z.string().optional(),
  }),
});
const MessageDelta = z.object({ delta: z.object({ stop_reason: z.string().nullable().optional() }) });
const MessageStart = z.object({
  message: z.object({
    usage: z.object({
      input_tokens: z.number(),
      cache_creation_input_tokens: z.number().nullable().optional(),
      cache_read_input_tokens: z.number().nullable().optional(),
    }),
  }),
});
const StreamError = z.object({ error: z.object({ type: z.string().optional(), message: z.string().optional() }) });

function finalizeBlock(b: DraftBlock): ApiBlock | null {
  switch (b.type) {
    case 'text':
      return b.text ? { type: 'text', text: b.text } : null;
    case 'thinking':
      return { type: 'thinking', thinking: b.text, signature: b.signature };
    case 'redacted_thinking':
      return { type: 'redacted_thinking', data: b.data };
    case 'tool_use': {
      // Ucieta odpowiedz (max_tokens) moze zostawic niepelny JSON - wtedy pusty input.
      let input: Record<string, unknown> = {};
      try {
        const parsed: unknown = b.json.trim() ? JSON.parse(b.json) : {};
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed as Record<string, unknown>;
      } catch {
        input = {};
      }
      return { type: 'tool_use', id: b.id, name: b.name, input };
    }
  }
}

/**
 * Wiadomosci dla Anthropic. Bloki thinking bez podpisu (myslenie innego dostawcy, np. Mistral -
 * podpis Anthropic nie istnieje) sa pomijane; wiadomosc asystenta zlozona tylko z nich znika
 * (API laczy sasiednie wiadomosci uzytkownika). Rozmowy prowadzone tylko u Anthropic maja zawsze
 * podpis - ich wiadomosci przechodza bez zmian.
 */
function anthropicMessages(messages: ModelMessage[]): ModelMessage[] {
  return messages.flatMap((m): ModelMessage[] => {
    if (typeof m.content === 'string' || !m.content.some((b) => b.type === 'thinking' && !b.signature)) return [m];
    const content = m.content.filter((b) => b.type !== 'thinking' || b.signature);
    return content.length > 0 ? [{ role: m.role, content }] : [];
  });
}

async function streamChat(req: ChatRequest, onEvent: (e: StreamEvent) => void): Promise<ModelResponse> {
  const messages = anthropicMessages(req.messages);
  const lastMessage = messages.length - 1;
  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    signal: req.signal,
    headers: headers(req.apiKey),
    body: JSON.stringify({
      model: req.model,
      max_tokens: req.maxTokens,
      stream: true,
      thinking: thinkingConfig(req.model, messages),
      // Cache: narzedzia + stala czesc systemu oraz prefiks historii do ostatniej wiadomosci.
      system: [
        { type: 'text', text: req.system.stable, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: req.system.context },
      ],
      tools: req.tools,
      messages: messages.map((m, i) => (i === lastMessage ? withCacheBreakpoint(m) : m)),
    }),
  });

  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    // Bez body: komunikat walidacji Anthropic potrafi cytowac fragment rozmowy.
    const err = describeError(res.status, errorMessageOf(body));
    console.error('[poliai] Anthropic API error', res.status, err.code);
    throw err;
  }

  const blocks = new Map<number, DraftBlock>();
  let stopReason = 'end_turn';
  let inputTokens = 0;

  const handle = (raw: unknown) => {
    const { type } = EventType.parse(raw);
    switch (type) {
      case 'message_start': {
        const usage = MessageStart.safeParse(raw);
        if (usage.success) {
          const u = usage.data.message.usage;
          inputTokens = u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
        }
        return;
      }
      case 'content_block_start': {
        const { index, content_block: cb } = BlockStart.parse(raw);
        const blockType = DraftBlockType.safeParse(cb.type);
        // Inne typy blokow (np. narzedzia serwerowe) nie sa uzywane przez PoliAI.
        if (!blockType.success) return;
        blocks.set(index, {
          type: blockType.data,
          text: cb.text ?? cb.thinking ?? '',
          signature: cb.signature ?? '',
          data: cb.data ?? '',
          id: cb.id ?? '',
          name: cb.name ?? '',
          json: '',
        });
        if (blockType.data === 'tool_use') {
          onEvent({ type: 'block_start', index, block: { type: 'tool_use', id: cb.id ?? '', name: cb.name ?? '' } });
        } else if (blockType.data !== 'redacted_thinking') {
          onEvent({ type: 'block_start', index, block: { type: blockType.data } });
        }
        return;
      }
      case 'content_block_delta': {
        const { index, delta } = BlockDelta.parse(raw);
        const block = blocks.get(index);
        if (!block) return;
        if (delta.type === 'text_delta' && delta.text !== undefined) {
          block.text += delta.text;
          onEvent({ type: 'block_delta', index, text: delta.text });
        } else if (delta.type === 'thinking_delta' && delta.thinking !== undefined) {
          block.text += delta.thinking;
          if (delta.thinking) onEvent({ type: 'block_delta', index, text: delta.thinking });
        } else if (delta.type === 'signature_delta' && delta.signature !== undefined) {
          block.signature += delta.signature;
        } else if (delta.type === 'input_json_delta' && delta.partial_json !== undefined) {
          block.json += delta.partial_json;
        }
        return;
      }
      case 'message_delta': {
        const { delta } = MessageDelta.parse(raw);
        if (delta.stop_reason) stopReason = delta.stop_reason;
        return;
      }
      case 'error': {
        const { error } = StreamError.parse(raw);
        console.error('[poliai] Anthropic stream error', error.type ?? 'unknown');
        throw describeError(error.type === 'overloaded_error' ? 529 : 500, error.message ?? '');
      }
    }
  };

  await forEachSseEvent(res.body, handle);

  const content = [...blocks.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, b]) => finalizeBlock(b))
    .filter((b): b is ApiBlock => b !== null);
  return { content, stopReason, inputTokens };
}

/**
 * Krotki wstep szybkim modelem (bez myslenia i narzedzi), rownolegle z glownym wywolaniem.
 * Strumieniuje przyrosty tekstu; zwraca pelny tekst.
 */
async function streamIntro(req: TextRequest, onDelta: (text: string) => void): Promise<string> {
  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    signal: req.signal,
    headers: headers(req.apiKey),
    body: JSON.stringify({
      model: req.model,
      max_tokens: 200,
      stream: true,
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
      system: req.system,
      messages: [{ role: 'user', content: req.prompt }],
    }),
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    throw describeError(res.status, errorMessageOf(body));
  }
  let text = '';
  await forEachSseEvent(res.body, (raw) => {
    const { type } = EventType.parse(raw);
    if (type !== 'content_block_delta') return;
    const { delta } = BlockDelta.parse(raw);
    if (delta.type === 'text_delta' && delta.text) {
      text += delta.text;
      onDelta(delta.text);
    }
  });
  return text;
}

const ForcedToolResponse = z.object({
  content: z.array(z.object({ type: z.string(), name: z.string().optional(), input: z.unknown().optional() })),
});

/** Strukturalne wyjscie szybkiego modelu: wymuszone narzedzie, bez myslenia i strumieniowania. */
async function forcedToolCall(req: ForcedToolRequest): Promise<unknown> {
  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    signal: req.signal,
    headers: headers(req.apiKey),
    body: JSON.stringify({
      model: req.model,
      max_tokens: req.maxTokens,
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
      system: req.system,
      tools: [req.tool],
      tool_choice: { type: 'tool', name: req.tool.name },
      messages: [{ role: 'user', content: req.prompt }],
    }),
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw describeError(res.status, errorMessageOf(JSON.stringify(body)));
  return ForcedToolResponse.parse(body).content.find((b) => b.type === 'tool_use' && b.name === req.tool.name)?.input;
}

const StructuredResponse = z.object({
  stop_reason: z.string().nullable().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});

/**
 * Odpowiedz jako JSON wg schematu (structured outputs, `output_config.format`). Bez narzedzi
 * i bez parametru thinking: nowsze modele (np. claude-sonnet-5-5) odrzucaja wymuszony
 * tool_choice i thinking "disabled", wiec myslenie zostaje domyslne dla modelu.
 */
async function structuredOutput(req: StructuredRequest): Promise<StructuredResult> {
  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    signal: req.signal,
    headers: headers(req.apiKey),
    body: JSON.stringify({
      model: req.model,
      max_tokens: req.maxTokens,
      output_config: { effort: req.effort, format: { type: 'json_schema', schema: req.schema } },
      system: req.system,
      messages: [{ role: 'user', content: req.prompt }],
    }),
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw describeError(res.status, errorMessageOf(JSON.stringify(body)));
  const parsed = StructuredResponse.parse(body);
  const text = parsed.content.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('');
  let value: unknown = null;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    value = null;
  }
  return { value, stopReason: parsed.stop_reason ?? null };
}

const MessageResponse = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});

/** Odczyt tekstu z obrazu (bez myslenia i strumieniowania). */
async function ocrImage(req: OcrRequest): Promise<string> {
  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    signal: req.signal,
    headers: headers(req.apiKey),
    body: JSON.stringify({
      model: req.model,
      max_tokens: req.maxTokens,
      thinking: { type: 'disabled' },
      system: req.system,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: req.image.mediaType, data: req.image.data } },
            { type: 'text', text: 'Przepisz tekst z tego obrazu.' },
          ],
        },
      ],
    }),
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw describeError(res.status, errorMessageOf(JSON.stringify(body)));
  return MessageResponse.parse(body)
    .content.map((b) => (b.type === 'text' ? (b.text ?? '') : ''))
    .join('')
    .trim();
}

function withCacheBreakpoint(message: ModelMessage): Record<string, unknown> {
  const content: ModelBlock[] =
    typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
  const lastCacheable = content.findLastIndex((b) => b.type === 'text' || b.type === 'tool_result');
  if (lastCacheable === -1) return message as unknown as Record<string, unknown>;
  return {
    role: message.role,
    content: content.map((b, i) => (i === lastCacheable ? { ...b, cache_control: { type: 'ephemeral' } } : b)),
  };
}

export const anthropicProvider: LlmProvider = {
  id: 'anthropic',
  defaultModel: 'claude-sonnet-4-6',
  defaultFastModel: 'claude-haiku-5-5',
  // Okno kontekstu modeli Claude 4.6+/5.x.
  contextWindowTokens: 200_000,
  // Limit 100 obrazow na zadanie; bajty z zapasem do limitu rozmiaru zadania (base64 = +33%).
  imageBudget: { count: 60, bytes: 18 * 1024 * 1024 },
  streamChat,
  streamIntro,
  forcedToolCall,
  structuredOutput,
  ocrImage,
  listModels,
  describeError,
};
