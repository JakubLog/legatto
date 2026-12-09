import { ArrowRight, ShieldAlert } from 'lucide-react';
import { useLocation } from 'react-router-dom';

import { crmUrl, isAdminSurface } from '@/lib/adminSurface';
import { RUNTIME_CONFIG, type RuntimeConfig } from '@/lib/runtime-config';

interface Props {
  config?: Pick<RuntimeConfig, 'surface' | 'crmOrigin'>;
}

/**
 * Stały baner CRM na hoście panelu administracyjnego (admin.app.<domena>): przypomina, że tu działają
 * funkcje wrażliwe, i prowadzi do tej samej strony w zwykłym CRM. Bez zamykania; poza surface 'admin' nic.
 */
export function AdminModeBanner({ config = RUNTIME_CONFIG }: Props) {
  const { pathname, search, hash } = useLocation();
  if (!isAdminSurface(config)) return null;
  const href = crmUrl(`${pathname}${search}${hash}`, config);

  return (
    <section
      aria-label="Tryb administratora"
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-amber-500/40 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:bg-amber-500/15 dark:text-amber-100 md:px-6"
    >
      <p className="flex min-w-0 flex-1 items-start gap-2">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
        <span>
          <strong className="font-semibold">Tryb administratora.</strong> Tu działają funkcje wrażliwe: konta
          użytkowników, reset 2FA, eksport danych i linki logowania.
        </span>
      </p>
      {href && (
        <a
          href={href}
          className="inline-flex shrink-0 items-center gap-1 rounded-md font-medium underline underline-offset-4 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Przejdź do zwykłego CRM
          <ArrowRight className="h-4 w-4" aria-hidden />
        </a>
      )}
    </section>
  );
}
