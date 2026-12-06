import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelMessage } from '../conversation.js';
import { LLM_PROVIDERS } from './index.js';
import { toChatMessages, ToolCallIdMap } from './openai-compatible.js';
import type { StreamEvent } from './types.js';

vi.spyOn(console, 'error').mockImplementation(() => {});

const mistral = LLM_PROVIDERS.mistral;
const MISTRAL_ID = /^[a-zA-Z0-9]{9}$/;

/** Odpowiedz SSE z podanych chunkow; tekst dzielony w przypadkowych miejscach (granice ramek). */
function sseResponse(chunks: unknown[]): Response {
  const text = [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'].join('');
  const parts = [text.slice(0, 7), text.slice(7, 120), text.slice(120)];
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function mockFetch(response: Response) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ID wywolan narzedzi', () => {
  it('ID spoza formatu Mistral mapuje deterministycznie na 9 znakow i z powrotem', () => {
    const a = new ToolCallIdMap(9);
    const b = new ToolCallIdMap(9);
    const mapped = a.toProvider('toolu_01ABCdefGHIjklMNOpqrSTU');
    expect(mapped).toMatch(MISTRAL_ID);
    expect(b.toProvider('toolu_01ABCdefGHIjklMNOpqrSTU')).toBe(mapped);
    expect(a.toInternal(mapped)).toBe('toolu_01ABCdefGHIjklMNOpqrSTU');
    expect(a.toProvider('toolu_02other')).not.toBe(mapped);
  });

  it('poprawne ID Mistral przechodzi bez zmian; brak ID = nowe poprawne', () => {
    const ids = new ToolCallIdMap(9);
    expect(ids.toProvider('aB3dE6gH9')).toBe('aB3dE6gH9');
    expect(ids.toInternal('zz9zz9zz9')).toBe('zz9zz9zz9');
    expect(ids.toInternal(null)).toMatch(MISTRAL_ID);
  });
});

describe('tlumaczenie wiadomosci', () => {
  it('tool_use / tool_result / obraz / thinking -> Chat Completions', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'Pokaż sprawy' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'myślę', signature: 'sig' },
          { type: 'text', text: 'Sprawdzam.' },
          { type: 'tool_use', id: 'toolu_01abc', name: 'cases_list', input: { limit: 5 } },
          { type: 'tool_use', id: 'aB3dE6gH9', name: 'me_briefing', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_01abc', content: '[]' },
          { type: 'tool_result', tool_use_id: 'aB3dE6gH9', content: 'brak', is_error: true },
          { type: 'text', text: 'Co na zdjęciu?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      },
      // Wiadomosc z samym mysleniem (np. ucieta u innego dostawcy) - pomijana, uzytkownicy scaleni.
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: '' }] },
      { role: 'user', content: 'Dalej' },
    ];
    const out = toChatMessages('SYS', messages, new ToolCallIdMap(9));
    const assistant = out[2];
    if (assistant.role !== 'assistant' || !assistant.tool_calls) throw new Error('brak tool_calls');
    const [first, second] = assistant.tool_calls;
    expect(first.id).toMatch(MISTRAL_ID);
    expect(second.id).toBe('aB3dE6gH9');
    expect(out).toEqual([
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'Pokaż sprawy' },
      {
        role: 'assistant',
        content: 'Sprawdzam.',
        tool_calls: [
          { id: first.id, type: 'function', function: { name: 'cases_list', arguments: '{"limit":5}' } },
          { id: 'aB3dE6gH9', type: 'function', function: { name: 'me_briefing', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: first.id, content: '[]' },
      { role: 'tool', tool_call_id: 'aB3dE6gH9', content: 'brak' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Co na zdjęciu?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          { type: 'text', text: 'Dalej' },
        ],
      },
    ]);
  });
});

describe('strumien Mistral', () => {
  it('sklada myslenie, tekst i fragmenty tool_calls w bloki wewnetrzne', async () => {
    const fetchMock = mockFetch(
      sseResponse([
        { choices: [{ index: 0, delta: { role: 'assistant', content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Hm' }] }] } }] },
        { choices: [{ index: 0, delta: { content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'm.' }] }] } }] },
        { choices: [{ index: 0, delta: { content: 'Spraw' } }] },
        { choices: [{ index: 0, delta: { content: [{ type: 'text', text: 'dzam.' }] } }] },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: 'Ab1Cd2Ef3', function: { name: 'cases_list', arguments: '{"lim' } },
                  { index: 1, id: 'Zz9Yy8Xx7', function: { name: 'me_briefing', arguments: '' } },
                ],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'it":5}' } }, { index: 1, function: { arguments: '{}' } }] } }] },
        // Kolejne wywolanie z indeksem 0, ale nowym ID - osobny blok.
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'Qq1Ww2Ee3', function: { name: 'users_list', arguments: '{}' } }] } }] },
        { choices: [{ index: 0, delta: { content: '' }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1234, completion_tokens: 50 } },
      ]),
    );
    const events: StreamEvent[] = [];
    const response = await mistral.streamChat(
      {
        apiKey: 'key',
        model: 'mistral-large-latest',
        system: { stable: 'A', context: 'B' },
        tools: [{ name: 'cases_list', description: 'Sprawy', input_schema: { type: 'object' } }],
        messages: [{ role: 'user', content: 'Hej' }],
        maxTokens: 100,
        signal: new AbortController().signal,
      },
      (e) => events.push(e),
    );

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.mistral.ai/v1/chat/completions');
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer key');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: 'mistral-large-latest',
      stream: true,
      max_tokens: 100,
      messages: [
        { role: 'system', content: 'A\n\nB' },
        { role: 'user', content: 'Hej' },
      ],
      tools: [{ type: 'function', function: { name: 'cases_list', description: 'Sprawy', parameters: { type: 'object' } } }],
    });

    expect(response).toEqual({
      content: [
        { type: 'thinking', thinking: 'Hmm.', signature: '' },
        { type: 'text', text: 'Sprawdzam.' },
        { type: 'tool_use', id: 'Ab1Cd2Ef3', name: 'cases_list', input: { limit: 5 } },
        { type: 'tool_use', id: 'Zz9Yy8Xx7', name: 'me_briefing', input: {} },
        { type: 'tool_use', id: 'Qq1Ww2Ee3', name: 'users_list', input: {} },
      ],
      stopReason: 'tool_use',
      inputTokens: 1234,
    });
    expect(events).toEqual([
      { type: 'block_start', index: 0, block: { type: 'thinking' } },
      { type: 'block_delta', index: 0, text: 'Hm' },
      { type: 'block_delta', index: 0, text: 'm.' },
      { type: 'block_start', index: 1, block: { type: 'text' } },
      { type: 'block_delta', index: 1, text: 'Spraw' },
      { type: 'block_delta', index: 1, text: 'dzam.' },
      { type: 'block_start', index: 2, block: { type: 'tool_use', id: 'Ab1Cd2Ef3', name: 'cases_list' } },
      { type: 'block_start', index: 3, block: { type: 'tool_use', id: 'Zz9Yy8Xx7', name: 'me_briefing' } },
      { type: 'block_start', index: 4, block: { type: 'tool_use', id: 'Qq1Ww2Ee3', name: 'users_list' } },
    ]);
  });

  it('finish_reason length -> max_tokens, stop -> end_turn', async () => {
    mockFetch(sseResponse([{ choices: [{ index: 0, delta: { content: 'Ok' }, finish_reason: 'length' }] }]));
    const req = {
      apiKey: 'k',
      model: 'm',
      system: { stable: '', context: '' },
      tools: [],
      messages: [{ role: 'user' as const, content: 'x' }],
      maxTokens: 10,
      signal: new AbortController().signal,
    };
    expect((await mistral.streamChat(req, () => {})).stopReason).toBe('max_tokens');
    mockFetch(sseResponse([{ choices: [{ index: 0, delta: { content: 'Ok' }, finish_reason: 'stop' }] }]));
    expect((await mistral.streamChat(req, () => {})).stopReason).toBe('end_turn');
  });
});

describe('bledy Mistral', () => {
  const cases: [number, unknown, string][] = [
    [401, { detail: 'Invalid API Key' }, 'AI_KEY_INVALID'],
    [402, { message: 'Out of credits.', code: '2308', type: 'billing_error' }, 'AI_NO_CREDITS'],
    [403, { message: 'Organization is inactive.', code: '2305' }, 'AI_KEY_FORBIDDEN'],
    [400, { message: 'Invalid model: mistral-foo', code: '1500', type: 'invalid_model' }, 'AI_MODEL_NOT_FOUND'],
    [400, { message: 'Prompt contains 200000 tokens, too large for model with 131072 maximum context length', code: '3059' }, 'POLIAI_TOO_LONG'],
    [422, { detail: [{ loc: ['body', 'messages'], msg: 'Field required' }] }, 'AI_UPSTREAM'],
    [429, { message: 'Rate limit exceeded', code: '1300' }, 'AI_RATE_LIMIT'],
  ];
  it.each(cases)('HTTP %i -> kod wspolny', async (status, body, code) => {
    mockFetch(new Response(JSON.stringify(body), { status }));
    await expect(mistral.listModels('k', new AbortController().signal)).rejects.toMatchObject({ code, status });
  });

  it('lista modeli: tylko czat z narzedziami, aliasy po modelach glownych', async () => {
    mockFetch(
      new Response(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: 'mistral-large-2512',
              name: 'Mistral Large',
              aliases: ['mistral-large-latest'],
              capabilities: { completion_chat: true, function_calling: true },
            },
            { id: 'mistral-embed', capabilities: { completion_chat: false, function_calling: false } },
            { id: 'mistral-large-latest', name: null, capabilities: { completion_chat: true, function_calling: true } },
          ],
        }),
        { status: 200 },
      ),
    );
    expect(await mistral.listModels('k', new AbortController().signal)).toEqual([
      { id: 'mistral-large-2512', display_name: 'Mistral Large' },
      { id: 'mistral-large-latest', display_name: 'mistral-large-latest' },
    ]);
  });
});
