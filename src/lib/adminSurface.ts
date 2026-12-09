// Powierzchnia admin (A5, migracja 20261121200000_admin_surface.sql).
//
// Na VPS ta sama SPA działa pod dwoma hostami w tailnecie: CRM (app.<domena>, surface 'crm') i panel
// administracyjny (admin.app.<domena>, surface 'admin', tylko urządzenia biura). Funkcje wrażliwe
// (eksport danych, tworzenie/usuwanie kont, reset 2FA, wylogowanie, linki logowania) backend
// odrzuca na CRM (proxy blokuje admin-*, require_admin_surface() rzuca 42501) - UI na CRM pokazuje
// zamiast nich odnośnik do panelu. Na admin.app CRM ma baner trybu administratora, a strona główna
// to rozdzielnik adresów biura. Na Vercelu surface = null i originy = null: wszystko jak dotąd.

import { RUNTIME_CONFIG, type RuntimeConfig } from '@/lib/runtime-config';

type SurfaceConfig = Pick<RuntimeConfig, 'surface' | 'adminOrigin'>;
type OfficeOrigins = Pick<RuntimeConfig, 'adminOrigin' | 'crmOrigin' | 'siteOrigin'>;

/** Adres ścieżki pod originem; null bez originu. */
function joinOrigin(origin: string | null, path: string): string | null {
  if (!origin) return null;
  return `${origin.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
}

/** Czy funkcje wrażliwe są tu niedostępne (CRM na VPS) i trzeba przejść do panelu administracyjnego. */
export function isAdminSurfaceRequired(config: SurfaceConfig = RUNTIME_CONFIG): boolean {
  return config.surface === 'crm';
}

/** Czy SPA działa na hoście panelu administracyjnego (admin.app.<domena>, VPS). */
export function isAdminSurface(config: Pick<RuntimeConfig, 'surface'> = RUNTIME_CONFIG): boolean {
  return config.surface === 'admin';
}

/** Co pokazuje adres `/` danego hosta: rozdzielnik (admin.app), od razu CRM (app) albo publiczną stronę (Vercel). */
export type RootIndex = { kind: 'launcher' } | { kind: 'redirect'; to: '/biuro' } | { kind: 'public' };

/**
 * Strona `/`: na admin.app.<domena> rozdzielnik adresów biura, na app.<domena> (VPS) od razu CRM - publiczna
 * strona posła ma własny adres, a ProtectedRoute odsyła niezalogowanych do /login. Na Vercelu (surface null)
 * publiczna strona główna jak dotąd.
 */
export function rootIndex(config: Pick<RuntimeConfig, 'surface'> = RUNTIME_CONFIG): RootIndex {
  if (config.surface === 'admin') return { kind: 'launcher' };
  if (config.surface === 'crm') return { kind: 'redirect', to: '/biuro' };
  return { kind: 'public' };
}

/** Adres tej samej ścieżki w panelu administracyjnym; null, gdy instancja nie ma osobnego hosta. */
export function adminUrl(path: string, config: SurfaceConfig = RUNTIME_CONFIG): string | null {
  return joinOrigin(config.adminOrigin, path);
}

/** Adres tej samej ścieżki w zwykłym CRM (app.<domena>); null, gdy origin CRM jest nieznany. */
export function crmUrl(path: string, config: Pick<RuntimeConfig, 'crmOrigin'> = RUNTIME_CONFIG): string | null {
  return joinOrigin(config.crmOrigin, path);
}

/**
 * Panel administratora biura (konsola serwera biura pod `/console/` na hoście panelu administracyjnego);
 * null, gdy instancja nie ma osobnego hosta (Vercel).
 */
export function consoleUrl(config: SurfaceConfig = RUNTIME_CONFIG): string | null {
  return adminUrl('/console/', config);
}

/**
 * Instalacja biurowa (VPS, dowolna powierzchnia): konta CRM zakłada panel biura → Osoby, nie CRM. Na Vercelu
 * (surface null) konta zakłada się w CRM jak dotąd.
 */
export function accountsManagedInConsole(config: Pick<RuntimeConfig, 'surface'> = RUNTIME_CONFIG): boolean {
  return config.surface !== null;
}

/** Strona „Osoby” panelu biura (zakładanie kont i urządzeń); null bez hosta panelu. */
export function consolePeopleUrl(config: SurfaceConfig = RUNTIME_CONFIG): string | null {
  return adminUrl('/console/osoby', config);
}

export type LauncherTarget = 'crm' | 'crm-admin' | 'console' | 'site';

export interface LauncherLink {
  target: LauncherTarget;
  href: string;
}

/**
 * Odnośniki strony startowej admin.app.<domena>, w stałej kolejności. Pomija cele, których originu
 * kontener nie dostał (np. starszy pakiet biura bez CRM_ORIGIN/SITE_ORIGIN).
 */
export function launcherLinks(config: OfficeOrigins = RUNTIME_CONFIG): LauncherLink[] {
  const links: [LauncherTarget, string | null][] = [
    ['crm', joinOrigin(config.crmOrigin, '/biuro')],
    ['crm-admin', joinOrigin(config.adminOrigin, '/biuro')],
    ['console', joinOrigin(config.adminOrigin, '/console/')],
    ['site', joinOrigin(config.siteOrigin, '/')],
  ];
  return links.flatMap(([target, href]) => (href ? [{ target, href }] : []));
}
