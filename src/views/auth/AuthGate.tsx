import React, { useEffect, useState } from 'react';
import { Eye, EyeOff, Globe, Lock, Server, ShieldCheck } from 'lucide-react';
import type { AuthSessionUser, AuthStatusResponse } from '../../types/index.ts';
import { useI18n } from '../../i18n/I18nContext.tsx';
import { SUPPORTED_LANGUAGES } from '../../i18n/translations.ts';
import { apiFetch } from '../../services/api.ts';

interface AuthGateProps {
  onAuthenticated: (token: string, user: AuthSessionUser) => void;
}

export function AuthGate({ onAuthenticated }: AuthGateProps) {
  const { lang, dict, setLang, fmt } = useI18n();
  const [status, setStatus] = useState<AuthStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    apiFetch<AuthStatusResponse>('/api/auth/status')
      .then((res) => {
        if (!active) return;
        setStatus(res);
        setUsername(res.suggestedOsUser || res.osUsers[0]?.username || 'root');
        setDisplayName(res.suggestedOsUser || dict.auth.defaultDisplayName);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : dict.auth.errStatus);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [dict.auth.defaultDisplayName, dict.auth.errStatus]);

  const isBootstrap = Boolean(status?.needsBootstrap);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (!username.trim()) {
      setError(dict.auth.errUsername);
      return;
    }
    if (isBootstrap) {
      if (password.length < 8) {
        setError(dict.auth.errPasswordLen);
        return;
      }
      if (password !== confirmPassword) {
        setError(dict.auth.errPasswordMatch);
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = isBootstrap ? '/api/auth/bootstrap' : '/api/auth/login';
      const res = await apiFetch<{ token: string; user: AuthSessionUser }>(endpoint, {
        method: 'POST',
        body: isBootstrap
          ? { username: username.trim(), displayName: displayName.trim(), password, language: lang }
          : { username: username.trim(), password, language: lang },
      });
      onAuthenticated(res.token, res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : dict.auth.errGeneric);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="liquid-canvas min-h-dvh text-[#E8EEF7] flex flex-col justify-center items-center px-6 py-12 overflow-hidden">
      <div className="liquid-orb-layer" aria-hidden="true">
        <div className="liquid-orb liquid-orb-teal" />
        <div className="liquid-orb liquid-orb-sky" />
        <div className="liquid-orb liquid-orb-indigo" />
      </div>
      <div className="relative z-10 w-full max-w-[440px]">
        <div className="mb-8 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-[#14B8A6]/30 to-[#38BDF8]/15 border border-[#5EEAD4]/30 shadow-[inset_0_1px_0_rgba(255,255,255,0.2)] flex items-center justify-center text-[#5EEAD4]">
              <Server className="w-4 h-4" />
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-white">
                {dict.common.appName}
              </h1>
              <p className="text-xs text-[#8A96A8]">{dict.auth.consoleSubtitle}</p>
            </div>
          </div>

          <div
            className="glass-subtle inline-flex items-center gap-1 p-1 rounded-xl"
            role="group"
            aria-label={dict.settings.languageLabel}
          >
            <Globe className="w-3.5 h-3.5 text-[#7C8BA1] ml-1.5 mr-0.5" />
            {SUPPORTED_LANGUAGES.map((item) => (
              <button
                key={item.code}
                type="button"
                onClick={() => setLang(item.code)}
                className={`px-2 py-1 text-[11px] font-mono uppercase rounded-lg transition-colors ${
                  lang === item.code
                    ? 'bg-[#14B8A6]/22 text-[#5EEAD4]'
                    : 'text-[#8A96A8] hover:text-white'
                }`}
              >
                {item.code}
              </button>
            ))}
          </div>
        </div>

        <div className="surface-card rounded-2xl p-7">
          {loading ? (
            <div className="space-y-4 animate-pulse">
              <div className="h-6 w-48 bg-white/[0.08] rounded" />
              <div className="h-4 w-full bg-[#161D28] rounded" />
              <div className="h-10 w-full bg-[#161D28] rounded-lg" />
              <div className="h-10 w-full bg-[#161D28] rounded-lg" />
              <div className="h-10 w-full bg-white/[0.08] rounded-lg" />
            </div>
          ) : (
            <>
              <div className="mb-6">
                <h2 className="text-lg font-semibold text-white">
                  {isBootstrap ? dict.auth.bootstrapTitle : dict.auth.loginTitle}
                </h2>
                <p className="text-sm text-[#8A96A8] mt-1.5 leading-relaxed">
                  {isBootstrap
                    ? dict.auth.bootstrapDesc
                    : status?.osAuthReady && status.authMode === 'pam'
                      ? dict.auth.pamDesc
                      : dict.auth.localDesc}
                </p>
              </div>

              {status && (
                <div className="mb-5 text-xs text-[#8A96A8] flex flex-wrap items-center gap-x-2 gap-y-1 pb-4 border-b border-white/[0.08]">
                  <span className={status.osAuthReady && status.authMode === 'pam' ? 'text-[#5EEAD4]' : ''}>
                    {status.osAuthReady && status.authMode === 'pam'
                      ? fmt(dict.auth.pamActive, { service: status.pamService })
                      : status.pamAvailable && !status.shadowReadable
                        ? dict.auth.pamDetectedNoShadow
                        : dict.auth.localScrypt}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{fmt(dict.auth.osAccountsCount, { count: status.osUsers.length })}</span>
                  {status.envOverrideActive && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-[#14B8A6]">{dict.auth.envOverride}</span>
                    </>
                  )}
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                  <label
                    htmlFor="os-user"
                    className="block text-xs font-medium text-[#C7D2E0] mb-1.5"
                  >
                    {dict.auth.usernameLabel}
                  </label>
                  <input
                    id="os-user"
                    list="os-users-list"
                    type="text"
                    autoComplete="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder={dict.auth.usernamePlaceholder}
                    className="w-full px-3.5 py-2.5 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white placeholder:text-slate-600 focus:outline-none focus:border-[#14B8A6] transition-colors"
                  />
                  <datalist id="os-users-list">
                    {status?.osUsers.map((u) => (
                      <option key={u.username} value={u.username}>
                        UID {u.uid} ({u.shell})
                      </option>
                    ))}
                  </datalist>
                </div>

                {isBootstrap && (
                  <div>
                    <label
                      htmlFor="display-name"
                      className="block text-xs font-medium text-[#C7D2E0] mb-1.5"
                    >
                      {dict.auth.displayNameLabel}
                    </label>
                    <input
                      id="display-name"
                      type="text"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      placeholder={dict.auth.displayNamePlaceholder}
                      className="w-full px-3.5 py-2.5 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white placeholder:text-slate-600 focus:outline-none focus:border-[#14B8A6] transition-colors"
                    />
                  </div>
                )}

                <div>
                  <label
                    htmlFor="password-input"
                    className="block text-xs font-medium text-[#C7D2E0] mb-1.5"
                  >
                    {isBootstrap ? dict.auth.newPasswordLabel : dict.auth.passwordLabel}
                  </label>
                  <div className="relative">
                    <input
                      id="password-input"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete={isBootstrap ? 'new-password' : 'current-password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full pl-3.5 pr-10 py-2.5 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white placeholder:text-slate-600 focus:outline-none focus:border-[#14B8A6] transition-colors"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? dict.auth.hidePassword : dict.auth.showPassword}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#8A96A8] hover:text-white transition-colors"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                {isBootstrap && (
                  <div>
                    <label
                      htmlFor="password-confirm"
                      className="block text-xs font-medium text-[#C7D2E0] mb-1.5"
                    >
                      {dict.auth.confirmPasswordLabel}
                    </label>
                    <input
                      id="password-confirm"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full px-3.5 py-2.5 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white placeholder:text-slate-600 focus:outline-none focus:border-[#14B8A6] transition-colors"
                    />
                  </div>
                )}

                {error && (
                  <p
                    role="alert"
                    className="text-xs text-[#FCA5A5] bg-[#EF4444]/10 border border-[#EF4444]/25 rounded-lg px-3 py-2"
                  >
                    {error}
                  </p>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full flex items-center justify-center gap-2 py-2.5 px-4 text-sm font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 transition-colors whitespace-nowrap"
                >
                  {isBootstrap ? <ShieldCheck className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
                  {submitting
                    ? dict.auth.verifying
                    : isBootstrap
                      ? dict.auth.claimPrimary
                      : dict.auth.signIn}
                </button>
              </form>
            </>
          )}
        </div>

        <p className="mt-5 text-center text-xs text-[#64748B]">{dict.auth.footerNote}</p>
      </div>
    </div>
  );
}
