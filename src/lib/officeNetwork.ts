// Dostępność backendu biura z tego urządzenia (tylko VPS).
//
// Na VPS hosty app.<domena> i admin.app.<domena> rozwiązują się wyłącznie w tailnecie biura (MagicDNS);
// publiczny DNS ich nie zna. Telefon bez włączonego Tailscale dostaje jednak z service workera zapisaną
// powłokę SPA i widział zwykły ekran logowania, jakby CRM był dostępny publicznie. Zanim SPA pokaże
// logowanie albo aplikację, sprawdza więc, czy backend w ogóle odpowiada. Brak odpowiedzi (błąd sieci,
// limit czasu) = urządzenie poza siecią biura; każda odpowiedź HTTP, także 5xx, = sieć działa, a błędy
// serwera obsługuje aplikacja jak dotąd. Na Vercelu (surface null) sprawdzenia nie ma.

import { RUNTIME_CONFIG, type RuntimeConfig } from '@/lib/runtime-config';

export type Reachability = 'reachable' | 'unreachable';

/** Limit czasu jednego sprawdzenia. */
export const PROBE_TIMEOUT_MS = 4_000;
/** Ponowne sprawdzenie, gdy backend nie odpowiada (ekran braku sieci biura albo baner). */
export const RECHECK_UNREACHABLE_MS = 10_000;
/** Ponowne sprawdzenie w trakcie pracy, żeby utratę sieci biura pokazać banerem. */
export const RECHECK_REACHABLE_MS = 30_000;

/** Czy SPA sprawdza sieć biura: tylko instalacja biurowa (VPS, dowolna powierzchnia). */
export function officeNetworkCheckRequired(config: Pick<RuntimeConfig, 'surface'> = RUNTIME_CONFIG): boolean {
  return config.surface !== null;
}

/**
 * Jedno sprawdzenie: dowolna odpowiedź HTTP = `reachable`, wyjątek fetch (DNS, brak trasy, TLS) albo
 * przekroczony limit czasu = `unreachable`. Bez ciasteczek i bez cache HTTP.
 */
export async function probeBackend(
  url: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<Reachability> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetchImpl(url, {
      method: 'GET',
      headers: apiKey ? { apikey: apiKey } : undefined,
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });
    return 'reachable';
  } catch {
    return 'unreachable';
  } finally {
    clearTimeout(timer);
  }
}

export interface NetworkState {
  /** Wynik ostatniego sprawdzenia; null = jeszcze żadnego. */
  last: Reachability | null;
  /** Czy w tej karcie backend odpowiedział choć raz (aplikacja została już pokazana). */
  everReachable: boolean;
}

export const INITIAL_NETWORK_STATE: NetworkState = { last: null, everReachable: false };

export function applyProbe(state: NetworkState, result: Reachability): NetworkState {
  return { last: result, everReachable: state.everReachable || result === 'reachable' };
}

/**
 * Co pokazać:
 * - `checking` - pierwsze sprawdzenie trwa,
 * - `blocked` - backend nie odpowiedział, zanim aplikacja się pokazała: ekran braku sieci biura
 *   zamiast logowania,
 * - `banner` - sieć zniknęła w trakcie pracy: aplikacja zostaje (bez wylogowania), nad nią baner,
 * - `app` - normalnie.
 */
export type NetworkView = 'checking' | 'blocked' | 'banner' | 'app';

export function networkView(state: NetworkState): NetworkView {
  if (state.last === null) return 'checking';
  if (state.last === 'reachable') return 'app';
  return state.everReachable ? 'banner' : 'blocked';
}

/**
 * Host serwera sieci biura (Headscale) do komunikatu: vpn.<domena>. Domena z originu strony posła,
 * a bez niego z bieżącego hosta (app.<domena> / admin.app.<domena>); null, gdy nie da się jej ustalić.
 */
export function officeVpnHost(
  config: Pick<RuntimeConfig, 'siteOrigin'> = RUNTIME_CONFIG,
  hostname: string = typeof window !== 'undefined' ? window.location.hostname : '',
): string | null {
  let domain: string | null = null;
  if (config.siteOrigin) {
    try {
      domain = new URL(config.siteOrigin).hostname;
    } catch {
      domain = null;
    }
  }
  if (!domain) {
    const match = /^(?:admin\.)?app\.(.+)$/.exec(hostname);
    domain = match ? match[1] : null;
  }
  return domain ? `vpn.${domain}` : null;
}
