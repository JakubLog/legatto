import { ExternalLink, UserPlus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { consolePeopleUrl } from '@/lib/adminSurface';
import { RUNTIME_CONFIG, type RuntimeConfig } from '@/lib/runtime-config';
import { cn } from '@/lib/utils';

interface Props {
  className?: string;
  config?: Pick<RuntimeConfig, 'surface' | 'adminOrigin'>;
}

/**
 * Instalacja biurowa (VPS): konta CRM zakłada się w jednym miejscu - panel biura → Osoby (konto CRM, dostęp
 * urządzenia i karta do przekazania w jednym kroku). Zastępuje „Dodaj osobę” (CreateUserDialog) w Zespole biura.
 */
export function ConsoleAccountsNotice({ className, config = RUNTIME_CONFIG }: Props) {
  const href = consolePeopleUrl(config);

  return (
    <div
      role="note"
      className={cn(
        'flex flex-col gap-3 rounded-xl border border-sky-500/30 bg-sky-500/5 p-4 text-sm @sm:flex-row @sm:items-center @sm:justify-between',
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-sky-500/10 text-sky-700 dark:text-sky-400">
          <UserPlus className="h-[18px] w-[18px]" />
        </span>
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium">Konta zakłada się w panelu biura → Osoby</p>
          <p className="text-[13px] text-muted-foreground">
            Tam dodasz osobę razem z dostępem jej telefonu lub komputera do sieci biura i wydrukujesz kartę do
            przekazania. Panel działa tylko na urządzeniach biura.
          </p>
        </div>
      </div>
      {href && (
        <Button asChild variant="outline" className="shrink-0">
          <a href={href} target="_blank" rel="noopener noreferrer">
            <ExternalLink className="h-4 w-4" />
            Otwórz panel biura
          </a>
        </Button>
      )}
    </div>
  );
}
