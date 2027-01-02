import { useEffect, useState } from 'react';
import { Globe, Send, User, X } from 'lucide-react';
import type { AppLanguage, AuthSessionUser } from '../types/index.ts';
import { useI18n } from '../i18n/I18nContext.tsx';
import { SUPPORTED_LANGUAGES } from '../i18n/translations.ts';
import { apiFetch } from '../services/api.ts';

interface UserSettingsModalProps {
  open: boolean;
  onClose: () => void;
  token: string;
  user: AuthSessionUser;
  onUserUpdated: (updated: AuthSessionUser) => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

const TELEGRAM_USERNAME_RE = /^[a-z][a-z0-9_]{4,31}$/;

function normalizeTgUsername(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

export function UserSettingsModal({
  open,
  onClose,
  token,
  user,
  onUserUpdated,
  onNotify,
}: UserSettingsModalProps) {
  const { lang, dict, setLang, fmt } = useI18n();
  const [saving, setSaving] = useState(false);
  const [tgUsername, setTgUsername] = useState(user.telegramUsername || '');
  const [savingTg, setSavingTg] = useState(false);
  const [tgError, setTgError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setTgUsername(user.telegramUsername || '');
      setTgError(null);
    }
  }, [open, user.telegramUsername]);

  if (!open) return null;

  async function handleSelectLanguage(next: AppLanguage) {
    if (next === lang && user.language === next) return;
    setSaving(true);
    try {
      const res = await apiFetch<{ user: AuthSessionUser }>('/api/auth/preferences', {
        method: 'PUT',
        token,
        body: { language: next },
      });
      setLang(next);
      onUserUpdated(res.user);
      const label =
        SUPPORTED_LANGUAGES.find((item) => item.code === next)?.nativeLabel || next.toUpperCase();
      onNotify(
        fmt(next === 'en' ? 'Language updated to {language}.' : 'Idioma actualizado a {language}.', {
          language: label,
        }),
        'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.settings.saveError, 'error');
    } finally {
      setSaving(false);
    }
  }

  async function saveTelegramUsername(rawValue: string) {
    const normalized = normalizeTgUsername(rawValue);
    if (normalized && !TELEGRAM_USERNAME_RE.test(normalized)) {
      setTgError(dict.settings.telegramInvalid);
      return;
    }
    setTgError(null);
    setSavingTg(true);
    try {
      const res = await apiFetch<{ user: AuthSessionUser }>('/api/auth/preferences', {
        method: 'PUT',
        token,
        body: { telegramUsername: normalized },
      });
      onUserUpdated(res.user);
      setTgUsername(res.user.telegramUsername || '');
      window.dispatchEvent(new CustomEvent('anodo:preferences-updated'));
      onNotify(
        normalized
          ? fmt(dict.settings.telegramSavedToast, { username: normalized })
          : dict.settings.telegramClearedToast,
        'info'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : dict.settings.saveError;
      setTgError(msg);
      onNotify(msg, 'error');
    } finally {
      setSavingTg(false);
    }
  }

  const normalizedDraft = normalizeTgUsername(tgUsername);
  const tgChanged = normalizedDraft !== (user.telegramUsername || '');

  const authLabel =
    user.authSource === 'pam'
      ? dict.settings.authPam
      : user.authSource === 'env'
        ? dict.settings.authEnv
        : dict.settings.authLocal;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="user-settings-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl surface-elevated p-6 shadow-2xl space-y-5"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="h-9 w-9 rounded-lg bg-[#14B8A6]/15 border border-[#14B8A6]/30 flex items-center justify-center text-[#14B8A6]">
              <User className="w-4 h-4" />
            </div>
            <div>
              <h2 id="user-settings-title" className="text-base font-semibold text-white">
                {dict.settings.title}
              </h2>
              <p className="text-xs text-[#8A96A8] mt-0.5">{dict.settings.subtitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-[#8A96A8] hover:text-white transition-colors"
            aria-label={dict.common.close}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="rounded-xl bg-[#0D1117] border border-slate-800/80 p-4 grid grid-cols-2 gap-3 text-xs">
          <div>
            <div className="text-[#7C8BA1]">{dict.settings.accountLabel}</div>
            <div className="font-mono text-white mt-0.5 truncate">{user.username}</div>
          </div>
          <div>
            <div className="text-[#7C8BA1]">{dict.settings.roleLabel}</div>
            <div className="text-white mt-0.5 truncate">{user.roleName}</div>
          </div>
          <div className="col-span-2">
            <div className="text-[#7C8BA1]">{dict.settings.authLabel}</div>
            <div className="text-[#5EEAD4] mt-0.5">{authLabel}</div>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void saveTelegramUsername(tgUsername);
          }}
          className="space-y-2.5"
        >
          <div className="flex items-center gap-2 text-xs font-medium text-[#C7D2E0]">
            <Send className="w-3.5 h-3.5 text-[#14B8A6]" />
            <label htmlFor="settings-telegram-username">
              {dict.settings.telegramUsernameLabel}
            </label>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm font-mono text-[#7C8BA1]"
              >
                @
              </span>
              <input
                id="settings-telegram-username"
                type="text"
                autoComplete="off"
                spellCheck={false}
                disabled={savingTg}
                value={tgUsername}
                onChange={(e) => {
                  setTgUsername(e.target.value);
                  if (tgError) setTgError(null);
                }}
                placeholder={dict.settings.telegramUsernamePlaceholder}
                className="w-full pl-7 pr-3 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white placeholder:text-[#5C697C] disabled:opacity-60 focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <button
              type="submit"
              disabled={savingTg || !tgChanged}
              className="px-3.5 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-45 transition-colors whitespace-nowrap"
            >
              {savingTg ? dict.common.saving : dict.settings.telegramSaveBtn}
            </button>
            {user.telegramUsername && (
              <button
                type="button"
                disabled={savingTg}
                onClick={() => void saveTelegramUsername('')}
                className="px-2.5 py-2 text-xs rounded-lg border border-slate-700/70 text-[#94A3B8] hover:text-white hover:border-slate-500 disabled:opacity-45 transition-colors whitespace-nowrap"
              >
                {dict.settings.telegramClearBtn}
              </button>
            )}
          </div>

          {tgError ? (
            <p className="text-[11px] text-[#FCA5A5] leading-relaxed">{tgError}</p>
          ) : (
            <p className="text-[11px] text-[#7C8BA1] leading-relaxed">
              {dict.settings.telegramUsernameHint}
            </p>
          )}
        </form>

        <div className="space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-medium text-[#C7D2E0]">
            <Globe className="w-3.5 h-3.5 text-[#14B8A6]" />
            <span>{dict.settings.languageLabel}</span>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            {SUPPORTED_LANGUAGES.map((item) => {
              const selected = lang === item.code;
              return (
                <button
                  key={item.code}
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSelectLanguage(item.code)}
                  className={`px-3.5 py-2.5 rounded-xl border text-left transition-colors disabled:opacity-60 ${
                    selected
                      ? 'border-[#14B8A6]/65 bg-[#14B8A6]/12 text-white'
                      : 'border-slate-800 bg-[#0D1117] text-[#94A3B8] hover:text-white hover:border-slate-700'
                  }`}
                >
                  <div className="text-sm font-medium">{item.nativeLabel}</div>
                  <div className="text-[11px] font-mono uppercase text-[#7C8BA1] mt-0.5">
                    {item.code}
                  </div>
                </button>
              );
            })}
          </div>
          <p className="text-[11px] text-[#7C8BA1] leading-relaxed">{dict.settings.languageHint}</p>
        </div>

        <div className="flex justify-end pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white transition-colors"
          >
            {dict.common.close}
          </button>
        </div>
      </div>
    </div>
  );
}
