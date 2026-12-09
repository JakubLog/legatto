import { ArrowUpRight, Globe, LayoutDashboard, ServerCog, ShieldCheck, type LucideIcon } from 'lucide-react';

import { AuthHeader, AuthLayout } from '@/components/auth/AuthLayout';
import { launcherLinks, type LauncherTarget } from '@/lib/adminSurface';
import { RUNTIME_CONFIG, type RuntimeConfig } from '@/lib/runtime-config';

const TARGETS: Record<LauncherTarget, { title: string; description: string; Icon: LucideIcon }> = {
  crm: {
    title: 'CRM',
    description: 'Codzienna praca całego zespołu biura: sprawy, kontakty, kalendarz. Działa na każdym urządzeniu w sieci biura.',
    Icon: LayoutDashboard,
  },
  'crm-admin': {
    title: 'CRM — tryb administratora',
    description:
      'Dla posła i administratora: reset 2FA, wylogowanie, eksport danych, linki logowania. Działa tylko na urządzeniach biura.',
    Icon: ShieldCheck,
  },
  console: {
    title: 'Panel biura',
    description:
      'Osoby (konta CRM i urządzenia), kopia danych, bezpieczeństwo i aktualizacje serwera. Osobne konto panelu. Działa tylko na urządzeniach biura.',
    Icon: ServerCog,
  },
  site: {
    title: 'Strona posła',
    description: 'Publiczna strona posła z formularzem zgłoszeń, dostępna dla każdego w internecie.',
    Icon: Globe,
  },
};

interface Props {
  config?: Pick<RuntimeConfig, 'adminOrigin' | 'crmOrigin' | 'siteOrigin'>;
}

/**
 * Strona startowa hosta panelu administracyjnego (admin.app.<domena>/, tylko VPS): zamiast publicznej strony
 * głównej odnośniki do adresów biura. Bez logowania - same linki; cele bez originu w konfiguracji są pomijane.
 */
export default function AdminLauncher({ config = RUNTIME_CONFIG }: Props) {
  const links = launcherLinks(config);

  return (
    <AuthLayout contentClassName="max-w-2xl" brandSubtitle="Urządzenie biura">
      <AuthHeader title="Dokąd chcesz przejść?" description="Adresy biura w jednym miejscu." />
      {links.length > 0 ? (
        <ul className="mt-6 grid gap-3 sm:grid-cols-2">
          {links.map(({ target, href }) => {
            const { title, description, Icon } = TARGETS[target];
            return (
              <li key={target}>
                <a
                  href={href}
                  className="group flex h-full flex-col gap-3 rounded-xl border bg-background p-5 shadow-sm transition-[border-color,box-shadow] hover:border-primary/40 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  <span className="flex items-center justify-between gap-3">
                    <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
                      <Icon className="h-5 w-5" aria-hidden />
                    </span>
                    <ArrowUpRight
                      className="h-4 w-4 text-muted-foreground transition-colors group-hover:text-primary"
                      aria-hidden
                    />
                  </span>
                  <span className="text-base font-semibold tracking-tight">{title}</span>
                  <span className="text-sm text-muted-foreground">{description}</span>
                </a>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mt-6 text-center text-sm text-muted-foreground">
          Ta instalacja nie ma skonfigurowanych adresów biura.
        </p>
      )}
    </AuthLayout>
  );
}
