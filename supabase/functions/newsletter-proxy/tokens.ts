// Neutralne tokeny w tresci maila (src/lib/newsletter/render.ts) i ich podmiana na tagi dostawcy.
// Renderer nie zna dostawcy: wstawia {{LEGATTO_FIRST_NAME}} i {{LEGATTO_UNSUBSCRIBE_URL}}, a proxy
// zamienia je tuz przed wysylka na tagi aktywnego dostawcy (MergeTags adaptera). Wersja web wydania
// (tryb 'web' renderera) nie zawiera tokenow.

export const FIRST_NAME_TOKEN = '{{LEGATTO_FIRST_NAME}}';
export const UNSUBSCRIBE_TOKEN = '{{LEGATTO_UNSUBSCRIBE_URL}}';

/** Tagi dostawcy wstawiane w miejsce tokenow. */
export interface MergeTags {
  firstName: string;
  unsubscribeUrl: string;
}

/**
 * Wysylka testowa idzie do jednego adresu poza lista (GR: kontakt tymczasowy, Resend: zwykly e-mail),
 * wiec tagi listy nie maja wartosci: bez imienia, link wypisu nieaktywny.
 */
export const TEST_MERGE_TAGS: MergeTags = { firstName: '', unsubscribeUrl: '#' };

export function applyMergeTags(text: string, tags: MergeTags): string {
  return text.replaceAll(FIRST_NAME_TOKEN, tags.firstName).replaceAll(UNSUBSCRIBE_TOKEN, tags.unsubscribeUrl);
}

/** Prawdziwa wysylka na liste wymaga linku wypisu (RODO, wymogi dostawcow). */
export function hasUnsubscribeToken(html: string): boolean {
  return html.includes(UNSUBSCRIBE_TOKEN);
}
