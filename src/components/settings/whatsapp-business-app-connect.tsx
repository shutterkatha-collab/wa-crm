'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Smartphone } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  COEXISTENCE_FEATURE_TYPE,
  parseEmbeddedSignupMessage,
} from '@/lib/whatsapp/embedded-signup';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  interface Window {
    FB?: any;
    fbAsyncInit?: () => void;
  }
}

const SDK_SRC = 'https://connect.facebook.net/en_US/sdk.js';
const GRAPH_VERSION = 'v21.0';

let sdkPromise: Promise<any> | null = null;
function loadFacebookSdk(appId: string): Promise<any> {
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise((resolve, reject) => {
    const init = () => {
      window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version: GRAPH_VERSION });
      resolve(window.FB);
    };
    if (window.FB) return init();
    window.fbAsyncInit = init;
    const s = document.createElement('script');
    s.src = SDK_SRC;
    s.async = true;
    s.defer = true;
    s.crossOrigin = 'anonymous';
    s.onerror = () => {
      sdkPromise = null;
      reject(new Error('Could not load the Facebook SDK (blocked by an ad blocker or Brave Shields?)'));
    };
    document.body.appendChild(s);
  });
  return sdkPromise;
}

interface Finish {
  wabaId: string;
  phoneNumberId: string | null;
  coexistence: boolean;
}

/**
 * "Connect WhatsApp Business app" — Meta Embedded Signup with the
 * coexistence feature, so a number already used in the WhatsApp Business
 * app keeps working there and also appears in the CRM.
 */
export function WhatsAppBusinessAppConnect({ onConnected }: { onConnected: () => void }) {
  const t = useTranslations('Settings.whatsapp.businessApp');
  const [settings, setSettings] = useState<{ enabled: boolean; appId: string | null; configId: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const codeRef = useRef<string | null>(null);
  const finishRef = useRef<Finish | null>(null);
  const submittedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/whatsapp/embedded-signup')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d) setSettings(d);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const complete = useCallback(async () => {
    const code = codeRef.current;
    const finish = finishRef.current;
    if (!code || !finish || submittedRef.current) return;
    submittedRef.current = true;
    try {
      const res = await fetch('/api/whatsapp/embedded-signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          waba_id: finish.wabaId,
          phone_number_id: finish.phoneNumberId,
          coexistence: finish.coexistence,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        toast.error(data.error || t('failed'), { duration: 12000 });
        return;
      }
      const name = data.phone_info?.verified_name || data.phone_info?.display_phone_number;
      toast.success(name ? t('connectedTo', { name }) : t('connected'), { duration: 8000 });
      if (data.coexistence && data.sync?.history !== 'requested') {
        toast.warning(t('historySyncFailed'), { duration: 12000 });
      }
      onConnected();
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  }, [onConnected, t]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const parsed = parseEmbeddedSignupMessage(event.origin, event.data);
      if (!parsed) return;
      if (parsed.kind === 'finish') {
        finishRef.current = parsed;
        void complete();
      } else if (parsed.kind === 'cancel') {
        setBusy(false);
        toast.info(t('cancelled'));
      } else {
        setBusy(false);
        toast.error(parsed.message);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [complete, t]);

  const start = async () => {
    if (!settings?.appId || !settings.configId) return;
    setBusy(true);
    codeRef.current = null;
    finishRef.current = null;
    submittedRef.current = false;
    try {
      const FB = await loadFacebookSdk(settings.appId);
      FB.login(
        (response: any) => {
          const code = response?.authResponse?.code;
          if (code) {
            codeRef.current = code;
            void complete();
          } else {
            setBusy(false);
          }
        },
        {
          config_id: settings.configId,
          response_type: 'code',
          override_default_response_type: true,
          extras: {
            setup: {},
            featureType: COEXISTENCE_FEATURE_TYPE,
            sessionInfoVersion: '3',
          },
        }
      );
    } catch (err) {
      setBusy(false);
      toast.error(err instanceof Error ? err.message : t('failed'));
    }
  };

  if (!settings) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Smartphone className="size-5" />
          {t('title')}
        </CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {settings.enabled ? (
          <Button onClick={start} disabled={busy}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : <Smartphone className="size-4" />}
            {busy ? t('connecting') : t('button')}
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">{t('notConfigured')}</p>
        )}
        <p className="text-xs text-muted-foreground">{t('note')}</p>
      </CardContent>
    </Card>
  );
}
