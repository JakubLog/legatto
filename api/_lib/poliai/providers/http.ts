// Wspolne dla adapterow dostawcow: czytanie strumienia SSE i wyciaganie komunikatu bledu z body.

/**
 * Wola `handle` dla kazdego zdarzenia `data:` strumienia SSE (JSON). Znacznik konca `[DONE]`
 * (API zgodne z OpenAI) jest pomijany.
 */
export async function forEachSseEvent(body: ReadableStream<Uint8Array>, handle: (event: unknown) => void): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const data = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data && data !== '[DONE]') handle(JSON.parse(data));
    }
  }
}

/**
 * Komunikat bledu z body odpowiedzi: `{ error: { message } }` (Anthropic, OpenAI), `{ message, code }`
 * i `{ detail }` (Mistral). Kod dostawcy (np. Mistral 1500, 3059) doklejony w nawiasie - po nim
 * rozpoznajemy przyczyne. Niepoprawny JSON = surowe body.
 */
export function errorMessageOf(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!parsed || typeof parsed !== 'object') return body;
  const root = parsed as { error?: unknown; message?: unknown; detail?: unknown; code?: unknown };
  const nested = root.error && typeof root.error === 'object' ? (root.error as { message?: unknown; code?: unknown }) : null;
  const message = nested?.message ?? root.message ?? root.detail;
  const code = nested?.code ?? root.code;
  const text = typeof message === 'string' ? message : message === undefined ? body : JSON.stringify(message);
  return typeof code === 'string' || typeof code === 'number' ? `${text} (code ${code})` : text;
}
