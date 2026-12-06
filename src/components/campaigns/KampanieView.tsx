import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Mail, Plus, RefreshCcw, WifiOff } from 'lucide-react';
import { toast } from 'sonner';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/AuthContext';
import { canWrite, isAdmin } from '@/lib/permissions';
import {
  isNewsletterSetupError,
  newsletterErrorCode,
  newsletterProviderLabel,
  useNewsletterHistory,
  useNewsletterStatus,
} from '@/hooks/useNewsletter';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useMpForms } from '@/hooks/useMpForms';
import {
  fetchNewsletterIssueTemplate,
  useNewsletterIssues,
  type NewsletterIssueSummary,
} from '@/hooks/useNewsletterIssues';

import { CampaignsList } from './CampaignsList';
import { NewsletterEditorDialog } from './NewsletterEditorDialog';
import { hasDraft } from './newsletter/draft';

interface Props {
  /** Nagłówek strony (PageHeader) z akcjami widoku. */
  renderHeader: (actions?: ReactNode) => ReactNode;
}

export function KampanieView({ renderHeader }: Props) {
  const { profile } = useAuth();
  const writer = canWrite(profile?.role);
  const isMobile = useIsMobile();
  const mp = useMpForms();

  const statusQ = useNewsletterStatus(true);
  const provider = statusQ.data?.provider ?? null;
  const providerLabel = newsletterProviderLabel(provider);
  const connected = statusQ.data?.ok === true;
  const historyQ = useNewsletterHistory(connected);
  const issuesQ = useNewsletterIssues(writer);

  const [editorOpen, setEditorOpen] = useState(false);
  /** Treść wydania wczytana do duplikowania; undefined = zwykły nowy newsletter / szkic. */
  const [duplicateFrom, setDuplicateFrom] = useState<unknown>(undefined);
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  const [confirmReplace, setConfirmReplace] = useState<NewsletterIssueSummary | null>(null);

  /** Wydania z aplikacji po `${provider}:${provider_newsletter_id}` - wersja online i duplikowanie. */
  const issuesByKey = useMemo(
    () =>
      Object.fromEntries(
        (issuesQ.data ?? [])
          .filter((i) => i.provider && i.provider_newsletter_id)
          .map((i) => [`${i.provider}:${i.provider_newsletter_id}`, i]),
      ),
    [issuesQ.data],
  );

  const openNew = () => {
    if (isMobile) return;
    setDuplicateFrom(undefined);
    setEditorOpen(true);
  };

  const duplicate = async (issue: NewsletterIssueSummary) => {
    if (isMobile) return;
    setConfirmReplace(null);
    setDuplicatingId(issue.id);
    try {
      setDuplicateFrom(await fetchNewsletterIssueTemplate(issue.id));
      setEditorOpen(true);
    } catch (err) {
      toast.error('Nie udało się wczytać wydania', {
        description: err instanceof Error ? err.message : 'Nieznany błąd',
      });
    } finally {
      setDuplicatingId(null);
    }
  };

  const requestDuplicate = (issue: NewsletterIssueSummary) => {
    if (profile?.id && hasDraft(profile.id)) setConfirmReplace(issue);
    else void duplicate(issue);
  };

  // Brak konfiguracji (klucz, dostawca niedostępny na instancji) - empty state z linkiem do panelu.
  if (statusQ.isError && isNewsletterSetupError(statusQ.error)) {
    const isPosel = isAdmin(profile?.role);
    const unavailable = newsletterErrorCode(statusQ.error) === 'NEWSLETTER_PROVIDER_UNAVAILABLE';
    return (
      <>
        {renderHeader()}
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed bg-card px-6 py-12 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div className="max-w-md space-y-1">
            <p className="text-base font-medium">
              {unavailable
                ? 'Wybrany dostawca newslettera jest niedostępny na tej instancji'
                : 'Newsletter nie jest skonfigurowany'}
            </p>
            <p className="text-sm text-muted-foreground">
              {isMobile
                ? 'Newsletter można skonfigurować na komputerze.'
                : isPosel
                  ? unavailable
                    ? 'Wybierz dostępnego dostawcę newslettera w Integracje → Newsletter.'
                    : 'Wpisz klucz API dostawcy newslettera w Integracje → Newsletter, żeby móc tworzyć i wysyłać kampanie.'
                  : `Skontaktuj się z ${mp.instrumental} lub Administratorem - musi skonfigurować newsletter w Integracje → Newsletter.`}
            </p>
          </div>
          {isPosel && (
            <Button asChild className="max-md:hidden">
              <Link to="/biuro/admin/integracje/newsletter">
                <Mail />
                Konfiguruj newsletter
              </Link>
            </Button>
          )}
        </div>
      </>
    );
  }

  // Inny błąd połączenia (także odrzucony klucz: check_status z ok=false)
  if (statusQ.isError || statusQ.data?.ok === false) {
    return (
      <>
        {renderHeader()}
        <div className="flex flex-col items-center gap-3 rounded-xl border bg-card px-6 py-12 text-center shadow-sm">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-destructive/10 text-destructive">
            <WifiOff className="h-5 w-5" />
          </div>
          <div className="max-w-md space-y-1">
            <p className="font-medium">Błąd połączenia z {provider ? providerLabel : 'dostawcą newslettera'}</p>
            <p className="break-words text-sm text-muted-foreground">{statusQ.data?.error ?? statusQ.error?.message}</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => statusQ.refetch()}>
            <RefreshCcw />
            Spróbuj ponownie
          </Button>
        </div>
      </>
    );
  }

  return (
    <>
      {renderHeader(
        writer && (
          <Button className="max-md:hidden" onClick={openNew} disabled={!connected}>
            <Plus />
            Nowa kampania
          </Button>
        ),
      )}

      <p className="text-[13px] text-muted-foreground">
        {provider ? `Historia wysyłek z ${providerLabel}.` : 'Historia wysyłek.'}{' '}
        {writer && !isMobile && 'Wydania wysłane z aplikacji mają wersję online i można je zduplikować jako punkt wyjścia.'}
      </p>

      <CampaignsList
        provider={provider}
        newsletters={historyQ.data ?? []}
        isLoading={statusQ.isLoading || historyQ.isLoading}
        error={historyQ.error}
        onCreate={writer && !isMobile && connected ? openNew : undefined}
        issuesByKey={issuesByKey}
        onDuplicate={writer && !isMobile && connected ? requestDuplicate : undefined}
        duplicatingId={duplicatingId}
        readOnly={isMobile}
      />

      {!isMobile && (
        <>
          <NewsletterEditorDialog open={editorOpen} onClose={() => setEditorOpen(false)} duplicateFrom={duplicateFrom} />

          <AlertDialog open={confirmReplace !== null} onOpenChange={(o) => !o && setConfirmReplace(null)}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Zastąpić niedokończony szkic?</AlertDialogTitle>
                <AlertDialogDescription>
                  Masz zapisany szkic newslettera. Kopia wydania „{confirmReplace?.subject}” zastąpi go — szkicu nie
                  będzie można przywrócić.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Anuluj</AlertDialogCancel>
                <AlertDialogAction onClick={() => confirmReplace && void duplicate(confirmReplace)}>
                  Zastąp szkicem z kopii
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
    </>
  );
}
