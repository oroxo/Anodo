import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { useRegisterSW } from 'virtual:pwa-register/react';
import { useI18n } from '../i18n/I18nContext.tsx';

declare const __APP_BUILD_ID__: string;

const CHECK_INTERVAL_MS = 5 * 60 * 1000;

interface VersionManifest {
  buildId?: unknown;
  builtAt?: unknown;
}

export function AppUpdateBanner() {
  const { dict } = useI18n();
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const checkingVersionRef = useRef(false);
  const fallbackTimerRef = useRef<number | null>(null);

  const [remoteBuildId, setRemoteBuildId] = useState<string | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [updating, setUpdating] = useState(false);

  const {
    needRefresh: [needRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisteredSW(_swUrl, registration) {
      registrationRef.current = registration ?? null;
    },
    onRegisterError() {
      // Ignore registration errors in restricted or HTTP dev environments.
    },
  });

  const checkForUpdate = useCallback(async () => {
    if (typeof window === 'undefined' || !navigator.onLine) return;

    const reg = registrationRef.current;
    if (reg) {
      try {
        await reg.update();
      } catch {
        // Ignore transient network errors during SW update checks.
      }
    }

    if (checkingVersionRef.current) return;
    checkingVersionRef.current = true;
    try {
      const res = await fetch(`/version.json?t=${Date.now()}`, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache' },
      });
      if (!res.ok) return;
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) return;
      const data = (await res.json()) as VersionManifest;
      if (typeof data.buildId === 'string' && data.buildId.length > 0) {
        if (data.buildId !== __APP_BUILD_ID__) {
          setRemoteBuildId(data.buildId);
        }
      }
    } catch {
      // Ignore offline/404/dev environments without version.json.
    } finally {
      checkingVersionRef.current = false;
    }
  }, []);

  useEffect(() => {
    void checkForUpdate();

    const intervalId = window.setInterval(() => {
      void checkForUpdate();
    }, CHECK_INTERVAL_MS);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void checkForUpdate();
      }
    };

    const onOnline = () => {
      void checkForUpdate();
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('online', onOnline);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', onOnline);
      if (fallbackTimerRef.current !== null) {
        window.clearTimeout(fallbackTimerRef.current);
      }
    };
  }, [checkForUpdate]);

  const updateKey = remoteBuildId || (needRefresh ? 'sw-waiting' : null);
  const visible = Boolean(updateKey) && dismissedKey !== updateKey;

  if (!visible) return null;

  const handleDismiss = () => {
    if (updateKey) {
      setDismissedKey(updateKey);
    }
  };

  const handleUpdate = async () => {
    if (updating) return;
    setUpdating(true);

    fallbackTimerRef.current = window.setTimeout(() => {
      window.location.reload();
    }, 3500);

    try {
      if (needRefresh) {
        await updateServiceWorker(true);
        return;
      }

      if (registrationRef.current) {
        try {
          await registrationRef.current.update();
          if (registrationRef.current.waiting) {
            await updateServiceWorker(true);
            return;
          }
        } catch {
          // Proceed with hard reload fallback below.
        }
      }

      if (navigator.onLine && 'caches' in window) {
        try {
          const keys = await window.caches.keys();
          await Promise.all(keys.map((key) => window.caches.delete(key)));
        } catch {
          // Ignore cache cleanup errors and reload anyway.
        }
      }
    } catch {
      // Fallback reload below will apply the latest version.
    }

    window.location.reload();
  };

  return (
    <div
      role="alertdialog"
      aria-live="polite"
      aria-labelledby="app-update-title"
      aria-describedby="app-update-desc"
      className="fixed top-[calc(env(safe-area-inset-top)+1rem)] left-4 right-4 sm:left-auto sm:right-5 z-[60] sm:w-[360px] rounded-2xl bg-[#0D1117]/95 backdrop-blur-md border border-[#14B8A6]/40 shadow-2xl p-4 text-[#E6ECF5]"
    >
      <div className="flex items-start gap-3">
        <div className="h-9 w-9 rounded-xl bg-[#14B8A6]/15 border border-[#14B8A6]/30 flex items-center justify-center text-[#5EEAD4] shrink-0">
          <RefreshCw className={`w-4 h-4 ${updating ? 'animate-spin' : ''}`} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-2">
            <h3 id="app-update-title" className="text-sm font-semibold text-white leading-snug">
              {dict.pwa.updateTitle}
            </h3>
            <button
              type="button"
              onClick={handleDismiss}
              disabled={updating}
              aria-label={dict.pwa.updateDismissAria}
              className="p-1 -m-1 rounded-md text-[#8A96A8] hover:text-white hover:bg-slate-800/60 transition-colors disabled:opacity-50"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <p id="app-update-desc" className="text-xs text-[#94A3B8] mt-1 leading-relaxed">
            {dict.pwa.updateDescription}
          </p>
          <div className="flex items-center gap-2 mt-3">
            <button
              type="button"
              onClick={() => void handleUpdate()}
              disabled={updating}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#14B8A6] text-[#07110F] text-xs font-semibold hover:bg-[#2DD4BF] transition-colors disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${updating ? 'animate-spin' : ''}`} />
              <span>{updating ? dict.pwa.updating : dict.pwa.updateNow}</span>
            </button>
            <button
              type="button"
              onClick={handleDismiss}
              disabled={updating}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-[#94A3B8] hover:text-white hover:bg-slate-800/60 transition-colors disabled:opacity-50"
            >
              {dict.pwa.updateLater}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
