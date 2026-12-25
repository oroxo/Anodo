import { useEffect, useState } from 'react';
import { Download, Share, X } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext.tsx';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const [isIOS, setIsIOS] = useState(false);

  useEffect(() => {
    const standalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    setIsInstalled(standalone);

    const ua = window.navigator.userAgent.toLowerCase();
    setIsIOS(/iphone|ipad|ipod/.test(ua));

    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };

    const onInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const install = async () => {
    if (!deferredPrompt) return false;
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
      setIsInstalled(true);
      setDeferredPrompt(null);
      return true;
    }
    return false;
  };

  return {
    isInstallable: Boolean(deferredPrompt),
    isInstalled,
    isIOS,
    install,
  };
}

export function PWAInstallButton({ compact = false }: { compact?: boolean }) {
  const { dict } = useI18n();
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) return null;

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={() => void install()}
        className={
          compact
            ? 'inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#14B8A6]/15 border border-[#14B8A6]/35 text-[11px] font-medium text-[#5EEAD4] hover:bg-[#14B8A6]/25 transition-colors whitespace-nowrap'
            : 'w-full flex items-center gap-2 px-3 py-2 rounded-lg bg-[#14B8A6]/15 border border-[#14B8A6]/30 text-xs font-medium text-[#5EEAD4] hover:bg-[#14B8A6]/25 transition-colors whitespace-nowrap'
        }
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        <span>{compact ? dict.pwa.installShort : dict.pwa.installApp}</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          className={
            compact
              ? 'inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#14B8A6]/15 border border-[#14B8A6]/35 text-[11px] font-medium text-[#5EEAD4] hover:bg-[#14B8A6]/25 transition-colors whitespace-nowrap'
              : 'w-full flex items-center gap-2 px-3 py-2 rounded-lg bg-[#14B8A6]/15 border border-[#14B8A6]/30 text-xs font-medium text-[#5EEAD4] hover:bg-[#14B8A6]/25 transition-colors whitespace-nowrap'
          }
        >
          <Download className="w-3.5 h-3.5 shrink-0" />
          <span>{compact ? dict.pwa.installShort : dict.pwa.installIos}</span>
        </button>

        {showIOSGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
            <div className="w-full max-w-sm rounded-2xl surface-elevated p-5 shadow-2xl space-y-4">
              <div className="flex items-start justify-between gap-3">
                <h3 className="text-base font-semibold text-white">{dict.pwa.iosTitle}</h3>
                <button
                  type="button"
                  onClick={() => setShowIOSGuide(false)}
                  className="p-1 text-[#8A96A8] hover:text-white"
                  aria-label={dict.common.close}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <ol className="space-y-2.5 text-sm text-[#CBD5E1] leading-relaxed">
                <li className="flex items-center gap-2">
                  <span className="font-mono text-xs text-[#14B8A6]">1.</span>
                  <span>
                    {dict.pwa.iosStep1Prefix}{' '}
                    <strong className="text-white inline-flex items-center gap-1">
                      {dict.pwa.iosShare} <Share className="w-3.5 h-3.5" />
                    </strong>{' '}
                    {dict.pwa.iosStep1Suffix}
                  </span>
                </li>
                <li className="flex items-center gap-2">
                  <span className="font-mono text-xs text-[#14B8A6]">2.</span>
                  <span>
                    {dict.pwa.iosStep2Prefix}{' '}
                    <strong className="text-white">{dict.pwa.iosAddToHome}</strong>.
                  </span>
                </li>
              </ol>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="w-full py-2.5 rounded-lg bg-[#14B8A6] text-[#07110F] text-xs font-semibold hover:bg-[#2DD4BF] transition-colors"
              >
                {dict.pwa.understood}
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
}

export function OfflineIndicator() {
  const { dict } = useI18n();
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  if (isOnline) return null;

  return (
    <div
      role="status"
      className="fixed bottom-20 lg:bottom-5 left-4 z-50 flex items-center gap-2 rounded-lg bg-[#F59E0B] px-3 py-1.5 text-xs font-semibold text-[#0A0D12] shadow-lg"
    >
      <span className="h-2 w-2 rounded-full bg-[#0A0D12] animate-pulse" />
      {dict.pwa.offlineBanner}
    </div>
  );
}
