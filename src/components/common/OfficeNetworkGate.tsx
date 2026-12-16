import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Loader2, RefreshCw, WifiOff } from 'lucide-react';

import { AuthHeader, AuthLayout } from '@/components/auth/AuthLayout';
import { Button } from '@/components/ui/button';
import {
  applyProbe,
  INITIAL_NETWORK_STATE,
  networkView,
  officeNetworkCheckRequired,
  officeVpnHost,
  probeBackend,
  RECHECK_REACHABLE_MS,
  RECHECK_UNREACHABLE_MS,
} from '@/lib/officeNetwork';
import { RUNTIME_CONFIG, type RuntimeConfig } from '@/lib/runtime-config';

type GateConfig = Pick<RuntimeConfig, 'surface' | 'supabaseUrl' | 'supabaseAnonKey' | 'siteOrigin'>;

interface GateProps {
  children: ReactNode;
  config?: GateConfig;
  fetchImpl?: typeof fetch;
}

/**
 * Instalacja biurowa (VPS): logowanie i aplikacja dopiero, gdy backend biura odpowiada. Bez odpowiedzi
 * na starcie - ekran braku sieci biura (zamiast zapisanej przez service worker powłoki, która udawała
 * działający CRM). Utrata sieci w trakcie pracy - baner nad aplikacją, bez wylogowania. Na Vercelu nic.
 */
export function OfficeNetworkGate({ children, config = RUNTIME_CONFIG, fetchImpl }: GateProps) {
  if (!officeNetworkCheckRequired(config)) return <>{children}</>;
  return (
    <OfficeNetworkCheck config={config} fetchImpl={fetchImpl}>
      {children}
    </OfficeNetworkCheck>
  );
}

function OfficeNetworkCheck({ children, config, fetchImpl = fetch }: Required<Pick<GateProps, 'config'>> & GateProps) {
  const [state, setState] = useState(INITIAL_NETWORK_STATE);
  const [checking, setChecking] = useState(false);
  const recheck = useRef<() => void>(() => {});
  const url = `${config.supabaseUrl.replace(/\/+$/, '')}/auth/v1/health`;
  const apiKey = config.supabaseAnonKey;

  useEffect(() => {
    let alive = true;
    let inFlight = false;
    let timer: number | undefined;

    // Jedno sprawdzenie naraz; kolejne planowane tylko przy widocznej karcie (10 s bez sieci, 30 s z siecią).
    const run = async () => {
      if (inFlight) return;
      inFlight = true;
      clearTimeout(timer);
      setChecking(true);
      const result = await probeBackend(url, apiKey, fetchImpl);
      inFlight = false;
      if (!alive) return;
      setChecking(false);
      setState((prev) => applyProbe(prev, result));
      if (document.visibilityState === 'visible') {
        timer = window.setTimeout(() => void run(), result === 'reachable' ? RECHECK_REACHABLE_MS : RECHECK_UNREACHABLE_MS);
      }
    };
    const onNetworkChange = () => void run();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void run();
      else clearTimeout(timer);
    };

    recheck.current = () => void run();
    void run();
    window.addEventListener('online', onNetworkChange);
    window.addEventListener('offline', onNetworkChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      alive = false;
      clearTimeout(timer);
      window.removeEventListener('online', onNetworkChange);
      window.removeEventListener('offline', onNetworkChange);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [url, apiKey, fetchImpl]);

  const view = networkView(state);
  const vpnHost = officeVpnHost(config);
  if (view === 'checking') {
    return (
      <div className="flex h-full items-center justify-center" role="status" aria-label="Sprawdzam połączenie z biurem">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-hidden />
      </div>
    );
  }
  if (view === 'blocked') {
    return <OfficeOfflineScreen vpnHost={vpnHost} checking={checking} onRetry={() => recheck.current()} />;
  }
  // Ten sam układ z banerem i bez - aplikacja nie odmontowuje się przy utracie sieci.
  return (
    <div className="flex h-full flex-col">
      {view === 'banner' && <OfficeNetworkBanner vpnHost={vpnHost} checking={checking} onRetry={() => recheck.current()} />}
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}

interface OfflineProps {
  vpnHost: string | null;
  checking: boolean;
  onRetry: () => void;
}

/** Pełny ekran zamiast logowania: urządzenie nie jest w sieci biura (Tailscale wyłączony). */
export function OfficeOfflineScreen({ vpnHost, checking, onRetry }: OfflineProps) {
  return (
    // Bez zapytania o treść strony posła: backend jest nieosiągalny.
    <AuthLayout brandSubtitle="">
      <AuthHeader
        icon={WifiOff}
        iconTone="destructive"
        title="Brak połączenia z siecią biura"
        description="CRM działa tylko na urządzeniach podłączonych do sieci biura."
      />
      <div className="mt-6 space-y-4 text-sm">
        <p className="text-center text-muted-foreground">
          Włącz aplikację Tailscale{vpnHost && <> (sieć {vpnHost})</>} i spróbuj ponownie. Połączenie sprawdzamy też
          sami co kilka sekund.
        </p>
        <Button className="w-full" onClick={onRetry} disabled={checking}>
          {checking ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
          Spróbuj ponownie
        </Button>
        <p className="text-center text-xs text-muted-foreground">
          Tailscale jest włączony, a ekran nie znika? Skontaktuj się z administratorem biura.
        </p>
      </div>
    </AuthLayout>
  );
}

/** Baner w trakcie pracy: sieć biura zniknęła, sesja i otwarty widok zostają. */
export function OfficeNetworkBanner({ vpnHost, checking, onRetry }: OfflineProps) {
  return (
    <section
      role="status"
      aria-label="Brak połączenia z siecią biura"
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-foreground md:px-6"
    >
      <p className="flex min-w-0 flex-1 items-start gap-2">
        <WifiOff className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
        <span>
          <strong className="font-semibold">Brak połączenia z siecią biura.</strong> Zmiany nie zostaną zapisane. Włącz
          aplikację Tailscale{vpnHost && <> (sieć {vpnHost})</>}.
        </span>
      </p>
      <Button variant="outline" size="sm" onClick={onRetry} disabled={checking}>
        {checking ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
        Spróbuj ponownie
      </Button>
    </section>
  );
}
