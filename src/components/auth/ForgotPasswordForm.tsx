import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { ArrowLeft, Loader2, MailCheck } from 'lucide-react';

import { AuthHeader } from '@/components/auth/AuthLayout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { supabase } from '@/integrations/supabase/client';
import { RESET_OFFLINE_MESSAGE, RESET_SENT_MESSAGE, requestPasswordReset } from '@/lib/passwordReset';

const schema = z.object({ email: z.string().trim().email('Nieprawidłowy adres email') });
type Values = z.infer<typeof schema>;

interface Props {
  defaultEmail: string;
  onBack: () => void;
}

/** „Nie pamiętam hasła”: link do nowego hasła e-mailem; ta sama odpowiedź dla każdego adresu. */
export function ForgotPasswordForm({ defaultEmail, onBack }: Props) {
  const [sent, setSent] = useState(false);
  const [offline, setOffline] = useState(false);
  const form = useForm<Values>({ resolver: zodResolver(schema), defaultValues: { email: defaultEmail } });

  const onSubmit = async ({ email }: Values) => {
    setOffline(false);
    const outcome = await requestPasswordReset(supabase.auth, email, `${window.location.origin}/login`);
    if (outcome === 'offline') setOffline(true);
    else setSent(true);
  };

  const back = (
    <div className="text-center">
      <button
        type="button"
        className="inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground max-md:min-h-11 max-md:text-sm"
        onClick={onBack}
      >
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
        Wróć do logowania
      </button>
    </div>
  );

  if (sent) {
    return (
      <>
        <AuthHeader title="Sprawdź skrzynkę" description="Link do ustawienia nowego hasła" />
        <div role="status" className="mt-6 flex items-start gap-3 rounded-lg border bg-muted/40 p-3 text-sm">
          <MailCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
          <p>{RESET_SENT_MESSAGE}</p>
        </div>
        <div className="mt-4">{back}</div>
      </>
    );
  }

  return (
    <>
      <AuthHeader title="Nie pamiętam hasła" description="Wyślemy link do ustawienia nowego hasła na adres konta." />
      <form onSubmit={form.handleSubmit(onSubmit)} className="mt-6 space-y-4" noValidate>
        <div className="space-y-1.5">
          <Label htmlFor="reset-email">Email</Label>
          <Input id="reset-email" type="email" autoComplete="email" autoFocus className="h-10 max-md:h-11" {...form.register('email')} />
          {form.formState.errors.email && <p className="text-xs text-destructive">{form.formState.errors.email.message}</p>}
        </div>
        {offline && (
          <p role="alert" className="text-xs text-destructive">
            {RESET_OFFLINE_MESSAGE}
          </p>
        )}
        <Button type="submit" size="lg" className="w-full" disabled={form.formState.isSubmitting}>
          {form.formState.isSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
          Wyślij link
        </Button>
        {back}
      </form>
    </>
  );
}
