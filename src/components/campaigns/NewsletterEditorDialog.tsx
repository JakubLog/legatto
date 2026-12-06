import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useForm, type FieldErrors } from 'react-hook-form';
import { zodFormResolver } from '@/lib/zodForm';
import { ArrowLeft, ArrowRight, Check, Copy, Globe, Loader2, Lock, Mail, Send, Undo2, X } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { useAuth } from '@/contexts/AuthContext';
import { isAdmin } from '@/lib/permissions';
import { useModuleOwners } from '@/hooks/useModuleOwners';

import {
  newsletterProviderLabel,
  newsletterTargetDefaults,
  useNewsletterLists,
  useNewsletterSenders,
  useNewsletterSettings,
  useNewsletterStatus,
  useSendNewsletter,
  useSendTestNewsletter,
} from '@/hooks/useNewsletter';
import { useNewsletterDefaults } from '@/hooks/useNewsletterDefaults';
import { useSiteContent } from '@/hooks/useSiteContent';
import { DEFAULT_SITE_IDENTITY } from '@/lib/siteContent';
import { useNewsletterConsentCount } from '@/hooks/useContacts';
import {
  NewsletterIssueFrozenError,
  NewsletterPublicationCancelledError,
  newsletterWebUrl,
  useNewsletterWebPublication,
  useSaveNewsletterIssue,
  useWithdrawNewsletterPublication,
} from '@/hooks/useNewsletterIssues';
import { usePublicSiteUrl } from '@/hooks/useSitePublish';
import { renderNewsletter, renderNewsletterPlain, type PreviewBlockKey } from '@/lib/newsletter/render';
import {
  DEFAULT_SECTIONS,
  DEFAULT_TEMPLATE,
  campaignNameFor,
  newsletterTemplateSchema,
  type NewsletterTemplate,
} from '@/lib/newsletter/types';

import { Builder } from './newsletter/Builder';
import { clearDraft, loadDraft, loadLayout, mergeTemplate, saveDraft, saveLayout } from './newsletter/draft';
import { PreviewPane } from './newsletter/PreviewPane';
import { SECTION_META, blockDomId, countErrors, pluralize } from './newsletter/sections';
import { SendStep } from './newsletter/SendStep';

interface Props {
  open: boolean;
  onClose: () => void;
  /** Treść wydania do zduplikowania (newsletter_issues.template) - zastępuje szkic. */
  duplicateFrom?: unknown;
}

type Step = 'edit' | 'send';

const DRAFT_SAVE_DELAY_MS = 600;

const BLOCK_LABELS: Record<'header' | 'footer', string> = { header: 'Nagłówek', footer: 'Stopka' };

export function NewsletterEditorDialog({ open, onClose, duplicateFrom }: Props) {
  const { profile } = useAuth();
  const userId = profile?.id ?? null;
  // Ustawienia czyta tylko Poseł (RLS) - pozostali wybierają listę i nadawcę ręcznie.
  const settingsQ = useNewsletterSettings();
  const statusQ = useNewsletterStatus(open);
  // Dostawcę rozstrzyga serwer (check_status); do tego czasu - wybór z ustawień.
  const provider = statusQ.data?.provider ?? settingsQ.data?.provider ?? null;
  const providerLabel = newsletterProviderLabel(provider);
  const targetDefaults = newsletterTargetDefaults(settingsQ.data, provider);
  const defaultsQ = useNewsletterDefaults();
  const siteQ = useSiteContent();
  // Dane posła do nagłówka i klauzuli RODO (site_identity); przed wczytaniem / przy błędzie - neutralne.
  const identity = siteQ.data?.identity ?? DEFAULT_SITE_IDENTITY;
  const listsQ = useNewsletterLists(open);
  const sendersQ = useNewsletterSenders(open);
  /** Nadawcy GetResponse (from-fields); Resend nadawców nie ma - adres z ustawień. */
  const senders = sendersQ.data?.senders ?? [];
  const consentCountQ = useNewsletterConsentCount();
  const sendMut = useSendNewsletter();
  const sendTestMut = useSendTestNewsletter();
  const saveIssueMut = useSaveNewsletterIssue();
  const publicSiteUrlQ = usePublicSiteUrl();
  const publicSiteUrl = publicSiteUrlQ.data ?? '';
  const publication = useNewsletterWebPublication();
  const withdrawMut = useWithdrawNewsletterPublication();
  const ownersQ = useModuleOwners();
  // Odpowiednik can_manage_newsletters() w bazie (RPC i tak to sprawdza).
  const canManageNewsletters =
    isAdmin(profile?.role) ||
    (ownersQ.data ?? []).some((o) => o.module === 'newsletter' && o.user_id === userId && o.user?.is_active !== false);

  const [step, setStep] = useState<Step>('edit');
  const [active, setActive] = useState<PreviewBlockKey | null>(null);
  const [scrollPreview, setScrollPreview] = useState(false);
  const [selectedListId, setSelectedListId] = useState('');
  const [selectedSenderId, setSelectedSenderId] = useState('');
  const [testEmail, setTestEmail] = useState('');
  const [testSentTo, setTestSentTo] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [restoredAt, setRestoredAt] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  /** Wydanie z issueIdRef zgłoszone do publikacji na stronie posła - jego treści nie da się już zmienić. */
  const [frozen, setFrozen] = useState(false);
  const initializedRef = useRef(false);
  const skipDraftFlushRef = useRef(false);
  /** Wydanie z wersją online tego newslettera (powstaje przy pierwszej wysyłce testowej / docelowej). */
  const issueIdRef = useRef<string | null>(null);
  const editorScrollRef = useRef<HTMLDivElement>(null);

  const defaultsReady =
    !defaultsQ.isLoading && !settingsQ.isLoading && !siteQ.isLoading && !publicSiteUrlQ.isLoading;

  const defaultValues = useMemo<NewsletterTemplate>(() => {
    const nd = defaultsQ.data;
    return {
      ...DEFAULT_TEMPLATE,
      header: {
        ...DEFAULT_TEMPLATE.header,
        avatar_url: nd?.header_avatar_url || DEFAULT_TEMPLATE.header.avatar_url,
        region_label: nd?.region_label || DEFAULT_TEMPLATE.header.region_label,
      },
      footer: {
        ...DEFAULT_TEMPLATE.footer,
        office_name:
          nd?.footer_office_name ||
          (identity.mp_name_genitive ? `Biuro Poselskie ${identity.mp_name_genitive}` : DEFAULT_TEMPLATE.footer.office_name),
        office_address: nd?.footer_office_address || DEFAULT_TEMPLATE.footer.office_address,
        contact_email: nd?.footer_contact_email || targetDefaults.fromEmail || DEFAULT_TEMPLATE.footer.contact_email,
        privacy_url: nd?.footer_privacy_url || DEFAULT_TEMPLATE.footer.privacy_url,
        social_x: nd?.footer_social_x || DEFAULT_TEMPLATE.footer.social_x,
        social_facebook: nd?.footer_social_facebook || DEFAULT_TEMPLATE.footer.social_facebook,
        social_instagram: nd?.footer_social_instagram || DEFAULT_TEMPLATE.footer.social_instagram,
        social_tiktok: nd?.footer_social_tiktok || DEFAULT_TEMPLATE.footer.social_tiktok,
        social_youtube: nd?.footer_social_youtube || DEFAULT_TEMPLATE.footer.social_youtube,
      },
    };
  }, [defaultsQ.data, targetDefaults.fromEmail, identity.mp_name_genitive]);

  const form = useForm<NewsletterTemplate>({
    resolver: zodFormResolver(newsletterTemplateSchema),
    defaultValues,
    mode: 'onBlur',
  });

  /** Świeży newsletter: stałe z ustawień + układ sekcji z ostatniej wysyłki. */
  const freshValues = useCallback(
    (): NewsletterTemplate => ({ ...defaultValues, sections: (userId && loadLayout(userId)) || DEFAULT_SECTIONS }),
    [defaultValues, userId],
  );

  // Inicjalizacja raz na otwarcie, dopiero gdy stałe newslettera są wczytane -
  // późniejsze odświeżenie zapytań nie nadpisuje tego, co użytkownik już wpisał.
  useEffect(() => {
    if (!open) {
      initializedRef.current = false;
      return;
    }
    if (initializedRef.current || !defaultsReady) return;
    initializedRef.current = true;
    skipDraftFlushRef.current = false;

    const fresh = freshValues();
    if (duplicateFrom !== undefined && duplicateFrom !== null) {
      // Kopia wydania: treść jak w oryginale, ale dzisiejsza data, nowa nazwa kampanii i nowy link online.
      const copy = mergeTemplate(fresh, duplicateFrom);
      const values = { ...copy, campaign_name: '', header: { ...copy.header, date_label: fresh.header.date_label } };
      form.reset(values);
      issueIdRef.current = null;
      setFrozen(false);
      setRestoredAt(null);
      setSavedAt(userId ? saveDraft(userId, values, null) : null);
      setActive(values.sections[0] ?? null);
    } else {
      const draft = userId ? loadDraft(userId, fresh) : null;
      form.reset(draft?.values ?? fresh);
      issueIdRef.current = draft?.issueId ?? null;
      setFrozen(false);
      setRestoredAt(draft?.savedAt ?? null);
      setSavedAt(draft?.savedAt ?? null);
      setActive(draft ? null : (fresh.sections[0] ?? null));
    }
    setScrollPreview(false);
    setStep('edit');
    setTestSentTo(null);
    setSelectedListId(targetDefaults.listId);
    setSelectedSenderId(targetDefaults.senderId);
    setTestEmail(profile?.email ?? '');
  }, [open, defaultsReady, freshValues, duplicateFrom, userId, form, targetDefaults.listId, targetDefaults.senderId, profile?.email]);

  // Autozapis szkicu (debounce) - zmiany od użytkownika, nie reset formularza.
  useEffect(() => {
    if (!open || !userId) return;
    let timer: number | undefined;
    const flush = () => {
      timer = undefined;
      setSavedAt(saveDraft(userId, form.getValues(), issueIdRef.current));
    };
    const sub = form.watch((_values, { name }) => {
      if (!name || !initializedRef.current) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(flush, DRAFT_SAVE_DELAY_MS);
    });
    return () => {
      sub.unsubscribe();
      if (timer !== undefined) {
        window.clearTimeout(timer);
        if (!skipDraftFlushRef.current) flush();
      }
    };
  }, [open, userId, form]);

  const scrollEditorTo = (id: string) =>
    requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }));

  /** Wybór bloku z podglądu / checklisty / palety: otwórz go w edytorze i pokaż w podglądzie. */
  const selectBlock = (key: PreviewBlockKey, fromPreview = false) => {
    setStep('edit');
    setActive(key);
    setScrollPreview(!fromPreview);
    scrollEditorTo(blockDomId(key));
  };

  const toggleBlock = (key: PreviewBlockKey) => {
    setActive((prev) => (prev === key ? null : key));
    setScrollPreview(true);
  };

  const discardDraft = () => {
    if (userId) clearDraft(userId);
    issueIdRef.current = null;
    setFrozen(false);
    const fresh = freshValues();
    form.reset(fresh);
    setRestoredAt(null);
    setSavedAt(null);
    setActive(fresh.sections[0] ?? null);
  };

  const handleInvalid = (errors: FieldErrors<NewsletterTemplate>) => {
    const values = form.getValues();
    const order: PreviewBlockKey[] = ['header', ...values.sections, 'footer'];
    const broken = order.filter((key) => countErrors(errors[key]) > 0);
    const basicsBroken = countErrors(errors.subject) + countErrors(errors.preheader) + countErrors(errors.campaign_name) > 0;

    const labels = [
      ...(basicsBroken ? ['Temat i zajawka'] : []),
      ...broken.map((key) => (key === 'header' || key === 'footer' ? BLOCK_LABELS[key] : SECTION_META[key].label)),
      ...(errors.sections ? ['Układ maila'] : []),
    ];
    toast.error('Uzupełnij brakujące pola', { description: labels.join(', ') });

    if (basicsBroken) {
      scrollEditorTo(blockDomId('basics'));
    } else if (broken[0]) {
      selectBlock(broken[0]);
    }
  };

  const goToSend = form.handleSubmit(() => {
    setStep('send');
    editorScrollRef.current?.scrollTo({ top: 0 });
  }, handleInvalid);

  const resolveTargets = () => ({
    listId: selectedListId || targetDefaults.listId,
    senderId: senders.length > 0 ? selectedSenderId || targetDefaults.senderId : '',
  });

  /** `forTest`: wysyłka testowa przez Resend idzie na jeden adres bez segmentu (GR dodaje adres do listy). */
  const requireTargets = (forTest = false) => {
    // Nagłówek i klauzula RODO muszą wskazywać posła - bez danych z bazy kampania nie wychodzi do listy.
    if (!siteQ.data?.identity.mp_name) {
      toast.error('Brak danych posła', {
        description: siteQ.isError
          ? 'Nie udało się wczytać danych posła. Odśwież stronę i spróbuj ponownie.'
          : 'Uzupełnij imię i nazwisko posła w Administracja → Strona główna.',
      });
      return null;
    }
    const targets = resolveTargets();
    if (!targets.listId && !(forTest && provider === 'resend')) {
      toast.error('Wybierz listę odbiorców');
      return null;
    }
    if (senders.length > 0 && !targets.senderId) {
      toast.error('Wybierz adres nadawcy');
      return null;
    }
    return targets;
  };

  /**
   * Zapisuje wydanie (wersja online pod /n/<slug>) i zwraca treść maila z linkiem do niej.
   * Kolejne testy nadpisują ten sam szkic wydania (ten sam slug). /n/<slug> serwuje tylko wydania
   * wysłane (portal) albo opublikowane na stronie posła, więc link z maila testowego zacznie działać
   * dopiero po publikacji / wysyłce kampanii.
   */
  const prepareMail = async (values: NewsletterTemplate) => {
    let issue;
    try {
      issue = await saveIssueMut.mutateAsync({
        id: issueIdRef.current,
        subject: values.subject,
        template: values,
        html_web: renderNewsletter(values, { mode: 'web', identity, publicSiteUrl }),
      });
    } catch (err) {
      if (err instanceof NewsletterIssueFrozenError) {
        setFrozen(true);
        throw err;
      }
      throw new Error(`Nie udało się zapisać wersji online: ${err instanceof Error ? err.message : 'nieznany błąd'}`);
    }
    issueIdRef.current = issue.id;
    if (userId) setSavedAt(saveDraft(userId, values, issue.id));
    const webUrl = newsletterWebUrl(issue.slug, publicSiteUrl);
    return {
      issueId: issue.id,
      html: renderNewsletter(values, { webUrl, identity, publicSiteUrl }),
      plain: renderNewsletterPlain(values, webUrl),
    };
  };

  /** Zmieniona treść zamrożonego wydania: kolejny zapis utworzy nowe wydanie (nowy link online). */
  const duplicateAsNew = () => {
    issueIdRef.current = null;
    setFrozen(false);
    if (userId) setSavedAt(saveDraft(userId, form.getValues(), null));
    toast.success('Treść zapisze się jako nowe wydanie', {
      description: 'Przy najbliższej wysyłce testowej lub docelowej powstanie nowe wydanie z nowym linkiem online.',
    });
  };

  const showFrozenToast = () =>
    toast.error('Wydanie jest już zgłoszone do publikacji', {
      description: 'Treść opublikowanego wydania nie może się zmienić. Zduplikuj je jako nowe wydanie.',
      action: { label: 'Duplikuj jako nowy', onClick: duplicateAsNew },
    });

  /** Zarządzający cofa zgłoszenie nieopublikowanego szkicu - treść wraca do edycji pod tym samym linkiem. */
  const withdrawPublication = async () => {
    const issueId = issueIdRef.current;
    if (!issueId) return;
    try {
      await withdrawMut.mutateAsync(issueId);
      setFrozen(false);
      toast.success('Zgłoszenie publikacji wycofane', {
        description: 'Wydanie wróciło do edycji. Przy najbliższej wysyłce docelowej zostanie zgłoszone ponownie.',
      });
    } catch (err) {
      toast.error('Nie udało się wycofać zgłoszenia publikacji', {
        description: err instanceof Error ? err.message : 'Nieznany błąd',
      });
    }
  };

  const handleSend = async () => {
    const targets = requireTargets();
    if (!targets) return;
    const values = form.getValues();
    try {
      const mail = await prepareMail(values);
      // Strona posła: wersja online musi być opublikowana przed wysyłką (newsletter-proxy to sprawdza).
      if (publicSiteUrl) await publication.publish(mail.issueId);
      // Proxy po sukcesie u dostawcy sam oznacza wydanie jako wysłane (status/sent_at zmienia tylko serwer).
      const result = await sendMut.mutateAsync({
        issue_id: mail.issueId,
        name: campaignNameFor(values),
        subject: values.subject,
        html: mail.html,
        plain: mail.plain,
        list_id: targets.listId,
        sender_id: targets.senderId || undefined,
      });
      if (result.issue_marked === false) {
        toast.warning('Newsletter wysłany, ale nie trafił do archiwum wydań');
      }
      if (userId) {
        skipDraftFlushRef.current = true;
        clearDraft(userId);
        saveLayout(userId, values.sections);
      }
      toast.success(`Kampania wysłana przez ${newsletterProviderLabel(result.provider)}`, {
        description: 'Sprawdź status w liście kampanii.',
      });
      setConfirmOpen(false);
      onClose();
    } catch (err) {
      if (err instanceof NewsletterPublicationCancelledError) {
        toast.info('Wysyłka wstrzymana', {
          description: 'Publikacja wersji online trwa dalej na serwerze biura. Wyślij kampanię ponownie za chwilę.',
        });
        return;
      }
      if (err instanceof NewsletterIssueFrozenError) {
        setConfirmOpen(false);
        showFrozenToast();
        return;
      }
      toast.error('Wysyłka nie powiodła się', {
        description: err instanceof Error ? err.message : 'Nieznany błąd',
      });
    }
  };

  const handleSendTest = async () => {
    const email = testEmail.trim();
    if (!email) {
      toast.error('Podaj adres e-mail testowy');
      return;
    }
    const targets = requireTargets(true);
    if (!targets) return;
    const values = form.getValues();
    try {
      const mail = await prepareMail(values);
      await sendTestMut.mutateAsync({
        email,
        subject: values.subject,
        html: mail.html,
        plain: mail.plain,
        list_id: targets.listId,
        sender_id: targets.senderId || undefined,
      });
      setTestSentTo(email);
      toast.success('Mail testowy wysłany', { description: `Sprawdź skrzynkę: ${email}` });
    } catch (err) {
      if (err instanceof NewsletterIssueFrozenError) {
        showFrozenToast();
        return;
      }
      toast.error('Wysyłka testowa nie powiodła się', {
        description: err instanceof Error ? err.message : 'Nieznany błąd',
      });
    }
  };

  const { listId, senderId } = resolveTargets();
  const listName = listsQ.data?.find((l) => l.id === listId)?.name;
  const senderName =
    senders.find((s) => s.id === senderId)?.name ||
    targetDefaults.fromName ||
    form.getValues('footer.office_name') ||
    '';
  const consentCount = consentCountQ.data ?? null;
  // Zapis wersji online (i publikacja na stronie posła) poprzedza wysyłkę - blokujemy przyciski także na ten czas.
  const publishing = publication.phase !== null;
  const sending = sendMut.isPending || publishing || (saveIssueMut.isPending && confirmOpen);
  const testing = sendTestMut.isPending || (saveIssueMut.isPending && !confirmOpen);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="flex h-[95vh] max-h-[95vh] max-w-[95vw] flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-[1440px]"
        onPointerDownOutside={(e) => e.preventDefault()}
      >
        <DialogHeader className="flex-row items-center gap-3 space-y-0 border-b px-5 py-3 pr-12 text-left">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Mail className="h-[18px] w-[18px]" />
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <DialogTitle>Nowy newsletter</DialogTitle>
            <DialogDescription className="flex items-center gap-1.5">
              {savedAt ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-600" />
                  Szkic zapisany {new Date(savedAt).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })} —
                  możesz zamknąć i wrócić później
                </>
              ) : (
                'Dodaj sekcje i uzupełnij treść. Szkic zapisuje się automatycznie.'
              )}
            </DialogDescription>
          </div>
          <ol className="hidden items-center gap-1 text-xs sm:flex" aria-label="Kroki">
            {(
              [
                ['edit', '1', 'Treść'],
                ['send', '2', 'Wysyłka'],
              ] as const
            ).map(([key, num, label]) => (
              <li
                key={key}
                aria-current={step === key ? 'step' : undefined}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium',
                  step === key ? 'bg-primary/10 text-primary' : 'text-muted-foreground',
                )}
              >
                <span
                  className={cn(
                    'flex h-4 w-4 items-center justify-center rounded-full text-[10px]',
                    step === key ? 'bg-primary text-primary-foreground' : 'bg-muted',
                  )}
                >
                  {num}
                </span>
                {label}
              </li>
            ))}
          </ol>
        </DialogHeader>

        <div className="flex min-h-0 flex-1">
          <div ref={editorScrollRef} className="w-full overflow-y-auto bg-muted/20 lg:w-[46%] lg:border-r">
            {!defaultsReady ? (
              <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Wczytuję ustawienia newslettera…
              </div>
            ) : step === 'edit' ? (
              <Builder
                form={form}
                active={active}
                onToggle={toggleBlock}
                onSelect={(key) => selectBlock(key)}
                restoredAt={restoredAt}
                onDiscardDraft={discardDraft}
              />
            ) : (
              <SendStep
                values={form.getValues()}
                onFix={(key) => selectBlock(key)}
                provider={provider}
                selectedListId={selectedListId}
                onListChange={setSelectedListId}
                selectedSenderId={selectedSenderId}
                onSenderChange={setSelectedSenderId}
                lists={listsQ.data ?? []}
                listsLoading={listsQ.isLoading}
                senders={senders}
                sendersLoading={sendersQ.isLoading}
                campaignName={campaignNameFor(form.getValues())}
                consentCount={consentCount}
                testEmail={testEmail}
                onTestEmailChange={setTestEmail}
                onSendTest={handleSendTest}
                testPending={testing}
                testSentTo={testSentTo}
              />
            )}
          </div>

          <div className="hidden min-w-0 flex-1 lg:flex">
            {defaultsReady && (
              <PreviewPane
                control={form.control}
                active={active}
                scrollToActive={scrollPreview}
                onSelect={(key) => selectBlock(key, true)}
                senderName={senderName}
                identity={identity}
              />
            )}
          </div>
        </div>

        <DialogFooter className="static bottom-auto !mb-0 border-t bg-muted/30 px-5 py-3 pb-3 sm:justify-between max-md:!mb-0">
          <div className="flex min-w-0 items-center gap-2">
            {step === 'send' && (
              <Button variant="ghost" onClick={() => setStep('edit')}>
                <ArrowLeft /> Wróć do treści
              </Button>
            )}
            {frozen && (
              <p className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                <Lock className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                <span className="truncate">Wydanie zgłoszone do publikacji - treść zamrożona.</span>
                <Button variant="outline" size="sm" onClick={duplicateAsNew}>
                  <Copy /> Duplikuj jako nowy
                </Button>
                {canManageNewsletters && (
                  <Button variant="outline" size="sm" onClick={withdrawPublication} disabled={withdrawMut.isPending || sending}>
                    <Undo2 /> Wycofaj zgłoszenie publikacji
                  </Button>
                )}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={onClose}>
              Zamknij
            </Button>
            {step === 'edit' ? (
              <Button onClick={goToSend} disabled={!defaultsReady}>
                Dalej: wysyłka <ArrowRight />
              </Button>
            ) : (
              <Button variant="brand" onClick={() => requireTargets() && setConfirmOpen(true)} disabled={sending || testing}>
                <Send />
                Wyślij kampanię
              </Button>
            )}
          </div>
        </DialogFooter>

        <AlertDialog open={confirmOpen} onOpenChange={(o) => !sending && setConfirmOpen(o)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Wysłać newsletter teraz?</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="space-y-2">
                  <p>
                    <span className="font-medium text-foreground">„{form.getValues('subject')}”</span> trafi do listy{' '}
                    <span className="font-medium text-foreground">{listName ?? `wybranej u ${providerLabel}`}</span>
                    {consentCount !== null && (
                      <> (w ePośle {pluralize(consentCount, 'kontakt', 'kontakty', 'kontaktów')} ze zgodą)</>
                    )}
                    .
                  </p>
                  {!testSentTo && <p>Nie wysłano maila testowego w tej sesji.</p>}
                  {publicSiteUrl && (
                    <p>
                      Najpierw wersja online zostanie opublikowana na stronie posła (zwykle 1-3 min), potem kampania
                      trafi do {providerLabel}. Po zgłoszeniu publikacji treści wydania nie można już zmienić.
                    </p>
                  )}
                  {publication.phase && (
                    <p className="flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-foreground" role="status">
                      <Globe className="h-4 w-4 shrink-0 text-primary" />
                      {publication.phase === 'requesting'
                        ? 'Zgłaszam publikację wersji online…'
                        : publication.phase === 'queued'
                          ? 'Wersja online czeka w kolejce publikacji strony…'
                          : 'Publikuję wersję online na stronie posła…'}
                      <Loader2 className="ml-auto h-4 w-4 shrink-0 animate-spin" />
                    </p>
                  )}
                  <p>Wysyłki nie da się cofnąć.</p>
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              {publishing ? (
                <Button variant="outline" onClick={publication.cancel}>
                  <X /> Anuluj oczekiwanie
                </Button>
              ) : (
                <AlertDialogCancel disabled={sending}>Anuluj</AlertDialogCancel>
              )}
              <AlertDialogAction
                onClick={(e) => {
                  e.preventDefault();
                  void handleSend();
                }}
                disabled={sending}
              >
                {sending ? <Loader2 className="animate-spin" /> : <Send />}
                {publicSiteUrl ? 'Opublikuj i wyślij' : 'Wyślij teraz'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}
