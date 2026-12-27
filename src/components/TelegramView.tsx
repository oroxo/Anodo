import React, { useCallback, useEffect, useState } from 'react';
import { Bell, Send, Users } from 'lucide-react';
import type { TelegramAuthorizedUserView, TelegramConfigView } from '../shared/types.ts';
import { apiFetch } from '../lib/api.ts';
import { formatDateTime } from '../lib/format.ts';
import { useI18n } from '../i18n/I18nContext.tsx';

interface TelegramViewProps {
  token: string;
  canManage: boolean;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

export function TelegramView({ token, canManage, onNotify }: TelegramViewProps) {
  const { dict, locale, fmt } = useI18n();
  const [config, setConfig] = useState<TelegramConfigView | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [botToken, setBotToken] = useState('');
  const [enabledUsers, setEnabledUsers] = useState<string[]>([]);
  const [cpuThreshold, setCpuThreshold] = useState(85);
  const [cpuSamples, setCpuSamples] = useState(3);
  const [memThreshold, setMemThreshold] = useState(85);
  const [diskThreshold, setDiskThreshold] = useState(90);
  const [cooldownMinutes, setCooldownMinutes] = useState(5);
  const [alertOnService, setAlertOnService] = useState(true);
  const [alertOnFastApi, setAlertOnFastApi] = useState(true);
  const [alertOnAuth, setAlertOnAuth] = useState(true);
  const [alertOnSsh, setAlertOnSsh] = useState(true);
  const [alertOnPower, setAlertOnPower] = useState(true);
  const [alertOnTemp, setAlertOnTemp] = useState(true);
  const [tempThreshold, setTempThreshold] = useState(80);
  const [batteryLow, setBatteryLow] = useState(20);
  const [batteryCritical, setBatteryCritical] = useState(10);
  const [autoShutdown, setAutoShutdown] = useState(false);
  const [enableCommands, setEnableCommands] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const applyConfig = useCallback((cfg: TelegramConfigView) => {
    setConfig(cfg);
    setEnabled(cfg.enabled);
    setEnabledUsers(Array.isArray(cfg.enabledUsers) ? cfg.enabledUsers : []);
    setCpuThreshold(cfg.rules.cpuThresholdPercent);
    setCpuSamples(cfg.rules.cpuSustainedSamples);
    setMemThreshold(cfg.rules.memoryThresholdPercent);
    setDiskThreshold(cfg.rules.diskThresholdPercent);
    setCooldownMinutes(cfg.rules.cooldownMinutes);
    setAlertOnService(cfg.rules.alertOnServiceEvent);
    setAlertOnFastApi(cfg.rules.alertOnFastApiEvent);
    setAlertOnAuth(cfg.rules.alertOnAuthFailure);
    setAlertOnSsh(cfg.rules.alertOnSshFailure !== false);
    setAlertOnPower(cfg.rules.alertOnPowerDisconnect ?? true);
    setAlertOnTemp(cfg.rules.alertOnHighTemperature !== false);
    setTempThreshold(
      typeof cfg.rules.temperatureThresholdCelsius === 'number'
        ? cfg.rules.temperatureThresholdCelsius
        : 80
    );
    setBatteryLow(cfg.rules.batteryLowThresholdPercent ?? 20);
    setBatteryCritical(cfg.rules.batteryCriticalThresholdPercent ?? 10);
    setAutoShutdown(Boolean(cfg.rules.autoShutdownOnCriticalBattery));
    setEnableCommands(cfg.rules.enableCommands !== false);
  }, []);

  const loadConfig = useCallback(async () => {
    const { config: cfg } = await apiFetch<{ config: TelegramConfigView }>('/api/telegram', {
      token,
    });
    return cfg;
  }, [token]);

  useEffect(() => {
    let active = true;
    loadConfig()
      .then((cfg) => {
        if (!active) return;
        applyConfig(cfg);
      })
      .catch((err) => {
        if (active) {
          onNotify(err instanceof Error ? err.message : dict.telegram.errLoad, 'error');
        }
      });

    const onPrefsUpdated = () => {
      loadConfig()
        .then((cfg) => {
          if (!active) return;
          setConfig(cfg);
        })
        .catch(() => {
          // ignore background refresh error
        });
    };
    window.addEventListener('anodo:preferences-updated', onPrefsUpdated);
    return () => {
      active = false;
      window.removeEventListener('anodo:preferences-updated', onPrefsUpdated);
    };
  }, [loadConfig, applyConfig]);

  function toggleUser(username: string) {
    setEnabledUsers((prev) =>
      prev.includes(username) ? prev.filter((u) => u !== username) : [...prev, username]
    );
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await apiFetch<{ config: TelegramConfigView }>('/api/telegram', {
        method: 'PUT',
        token,
        body: {
          enabled,
          botToken: botToken.trim() || undefined,
          enabledUsers,
          rules: {
            cpuThresholdPercent: cpuThreshold,
            cpuSustainedSamples: cpuSamples,
            memoryThresholdPercent: memThreshold,
            diskThresholdPercent: diskThreshold,
            cooldownMinutes,
            alertOnServiceEvent: alertOnService,
            alertOnFastApiEvent: alertOnFastApi,
            alertOnAuthFailure: alertOnAuth,
            alertOnSshFailure: alertOnSsh,
            alertOnPowerDisconnect: alertOnPower,
            alertOnHighTemperature: alertOnTemp,
            temperatureThresholdCelsius: tempThreshold,
            batteryLowThresholdPercent: batteryLow,
            batteryCriticalThresholdPercent: batteryCritical,
            autoShutdownOnCriticalBattery: autoShutdown,
            enableCommands,
          },
        },
      });
      applyConfig(res.config);
      setBotToken('');
      onNotify(dict.telegram.savedToast, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.telegram.errSave, 'error');
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    try {
      const res = await apiFetch<{ ok: boolean; statusText: string; config: TelegramConfigView }>(
        '/api/telegram/test',
        { method: 'POST', token }
      );
      applyConfig(res.config);
      onNotify(res.statusText, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.telegram.errTest, 'error');
      loadConfig()
        .then((cfg) => setConfig(cfg))
        .catch(() => {
          // ignore refresh error
        });
    } finally {
      setTesting(false);
    }
  }

  function renderUserBadge(u: TelegramAuthorizedUserView) {
    if (!u.accountEnabled) {
      return (
        <span className="text-[11px] font-medium text-[#7C8BA1]">
          {dict.telegram.accountDisabledBadge}
        </span>
      );
    }
    if (!u.telegramUsername) {
      return (
        <span className="text-[11px] font-medium text-[#7C8BA1]">
          {dict.telegram.noTgUsernameBadge}
        </span>
      );
    }
    if (u.linked) {
      return (
        <span className="text-[11px] font-medium text-[#5EEAD4]">
          {dict.telegram.linkedBadge}
        </span>
      );
    }
    return (
      <span className="text-[11px] font-medium text-[#FBBF24]">
        {dict.telegram.pendingStartBadge}
      </span>
    );
  }

  if (!config) {
    return <div className="surface-card rounded-xl h-80 animate-pulse" />;
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">{dict.telegram.title}</h2>
          <p className="text-sm text-[#8A96A8] mt-0.5">{dict.telegram.subtitle}</p>
        </div>

        {canManage && (
          <button
            type="button"
            disabled={testing || !config.tokenConfigured || config.enabledUserCount === 0}
            onClick={() => void handleTest()}
            className="flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-white hover:border-[#14B8A6] disabled:opacity-40 transition-colors whitespace-nowrap"
          >
            <Send className="w-3.5 h-3.5 text-[#14B8A6]" />
            {testing ? dict.telegram.sending : dict.telegram.sendTest}
          </button>
        )}
      </div>

      <form onSubmit={handleSave} className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {/* Credentials & Enabled Users Card */}
        <div className="surface-card rounded-xl p-6 space-y-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Bell className="w-4 h-4 text-[#14B8A6]" />
              <h3 className="text-sm font-semibold text-white">{dict.telegram.botConnection}</h3>
            </div>
            <label className="flex items-center gap-2 text-xs text-[#CBD5E1] cursor-pointer">
              <input
                type="checkbox"
                disabled={!canManage}
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="accent-[#14B8A6] w-4 h-4"
              />
              {enabled ? dict.telegram.enabled : dict.telegram.paused}
            </label>
          </div>

          <div className="text-xs text-[#8A96A8] pb-3 border-b border-slate-800/80 flex flex-wrap gap-x-3 gap-y-1">
            <span>
              Token:{' '}
              <span className="font-mono text-white">
                {config.tokenMasked || dict.telegram.notConfigured}
              </span>
            </span>
            <span aria-hidden="true">·</span>
            <span className="text-[#CBD5E1]">
              {fmt(dict.telegram.usersSummary, {
                enabled: config.enabledUserCount,
                linked: config.linkedCount,
              })}
            </span>
            {config.envOverride && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[#14B8A6]">{dict.telegram.envTokenActive}</span>
              </>
            )}
          </div>

          {!enabled && (
            <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 px-3.5 py-2.5 text-xs text-amber-200 leading-relaxed">
              {dict.telegram.pausedHint}
            </div>
          )}

          <div>
            <label className="block text-xs text-[#8A96A8] mb-1.5">
              {dict.telegram.tokenLabel}
            </label>
            <input
              type="password"
              disabled={!canManage}
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder={dict.telegram.botTokenPlaceholder}
              className="w-full px-3.5 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white disabled:opacity-50 focus:outline-none focus:border-[#14B8A6]"
            />
          </div>

          {/* Authorized panel users */}
          <div className="space-y-2.5 pt-2 border-t border-slate-800/80">
            <div className="flex items-center gap-2">
              <Users className="w-3.5 h-3.5 text-[#14B8A6]" />
              <h4 className="text-xs font-semibold text-white">
                {dict.telegram.authorizedUsersTitle}
              </h4>
            </div>
            <p className="text-[11px] text-[#8A96A8] leading-relaxed">
              {dict.telegram.authorizedUsersHint}
            </p>

            {config.authorizedUsers.length === 0 ? (
              <div className="rounded-lg bg-[#0D1117] border border-slate-800/70 px-3.5 py-3 text-xs text-[#7C8BA1]">
                {dict.telegram.authorizedUsersEmpty}
              </div>
            ) : (
              <div className="rounded-lg bg-[#0D1117] border border-slate-800/80 divide-y divide-slate-800/70 overflow-hidden">
                {config.authorizedUsers.map((u) => {
                  const checked = enabledUsers.includes(u.username);
                  const disabled = !canManage || !u.accountEnabled;
                  return (
                    <label
                      key={u.username}
                      className={`flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs transition-colors ${
                        disabled
                          ? 'opacity-60 cursor-not-allowed'
                          : 'cursor-pointer hover:bg-slate-800/35'
                      } ${checked ? 'bg-[#14B8A6]/8' : ''}`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <input
                          type="checkbox"
                          disabled={disabled}
                          checked={checked}
                          onChange={() => toggleUser(u.username)}
                          className="accent-[#14B8A6] w-4 h-4 shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-medium text-white truncate">
                              {u.displayName || u.username}
                            </span>
                            <span className="font-mono text-[11px] text-[#7C8BA1]">
                              {u.username}
                            </span>
                          </div>
                          <div className="text-[11px] text-[#8A96A8] mt-0.5 flex items-center gap-2 flex-wrap">
                            <span>{u.roleName}</span>
                            {u.telegramUsername && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono text-[#CBD5E1]">
                                  @{u.telegramUsername}
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="shrink-0 text-right">{renderUserBadge(u)}</div>
                    </label>
                  );
                })}
              </div>
            )}

            <p className="text-[11px] text-[#7C8BA1] leading-relaxed">
              {dict.telegram.startHint} {dict.telegram.openSettingsHint}
            </p>
          </div>

          <div className="pt-3 border-t border-slate-800/80 text-xs text-[#8A96A8] space-y-1">
            <div>
              {dict.telegram.lastSent}{' '}
              <span className="font-mono text-[#CBD5E1]">
                {formatDateTime(config.lastSentAt, locale)}
              </span>
            </div>
            <div>
              {dict.telegram.statusLabel}{' '}
              <span className="text-[#CBD5E1]">
                {config.lastStatus || dict.telegram.noSends}
              </span>
            </div>
            <div>
              {dict.telegram.interactiveBot}{' '}
              <span className={config.commandsActive ? 'text-[#5EEAD4]' : 'text-[#8A96A8]'}>
                {config.commandsStatus || dict.telegram.standby}
              </span>
            </div>
          </div>
        </div>

        {/* Threshold Rules */}
        <div className="surface-card rounded-xl p-6 space-y-5">
          <h3 className="text-sm font-semibold text-white">{dict.telegram.thresholdsTitle}</h3>

          <div className="space-y-4">
            <div>
              <div className="flex justify-between text-xs mb-1.5">
                <span className="text-[#CBD5E1]">{dict.telegram.cpuThreshold}</span>
                <span className="font-mono tabular-nums text-[#14B8A6]">{cpuThreshold}%</span>
              </div>
              <input
                type="range"
                min={20}
                max={99}
                disabled={!canManage}
                value={cpuThreshold}
                onChange={(e) => setCpuThreshold(Number(e.target.value))}
                className="w-full accent-[#14B8A6]"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1.5">
                <span className="text-[#CBD5E1]">{dict.telegram.memThreshold}</span>
                <span className="font-mono tabular-nums text-[#38BDF8]">{memThreshold}%</span>
              </div>
              <input
                type="range"
                min={20}
                max={99}
                disabled={!canManage}
                value={memThreshold}
                onChange={(e) => setMemThreshold(Number(e.target.value))}
                className="w-full accent-[#38BDF8]"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1.5">
                <span className="text-[#CBD5E1]">{dict.telegram.diskThreshold}</span>
                <span className="font-mono tabular-nums text-[#F59E0B]">{diskThreshold}%</span>
              </div>
              <input
                type="range"
                min={20}
                max={99}
                disabled={!canManage}
                value={diskThreshold}
                onChange={(e) => setDiskThreshold(Number(e.target.value))}
                className="w-full accent-[#F59E0B]"
              />
            </div>

            <div className={alertOnTemp ? '' : 'opacity-50'}>
              <div className="flex justify-between text-xs mb-1.5">
                <span className="text-[#CBD5E1]">{dict.telegram.tempThreshold}</span>
                <span className="font-mono tabular-nums text-[#F97316]">{tempThreshold}°C</span>
              </div>
              <input
                type="range"
                min={40}
                max={115}
                disabled={!canManage || !alertOnTemp}
                value={tempThreshold}
                onChange={(e) => setTempThreshold(Number(e.target.value))}
                className="w-full accent-[#F97316]"
              />
            </div>

            <div className="grid grid-cols-2 gap-4 pt-1">
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.telegram.batteryLow}
                </label>
                <input
                  type="number"
                  min={5}
                  max={95}
                  disabled={!canManage}
                  value={batteryLow}
                  onChange={(e) => setBatteryLow(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
              </div>
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.telegram.batteryCritical}
                </label>
                <input
                  type="number"
                  min={2}
                  max={50}
                  disabled={!canManage}
                  value={batteryCritical}
                  onChange={(e) => setBatteryCritical(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.telegram.cpuSamples}
                </label>
                <input
                  type="number"
                  min={1}
                  max={30}
                  disabled={!canManage}
                  value={cpuSamples}
                  onChange={(e) => setCpuSamples(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
              </div>
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.telegram.cooldown}
                </label>
                <input
                  type="number"
                  min={1}
                  max={120}
                  disabled={!canManage}
                  value={cooldownMinutes}
                  onChange={(e) => setCooldownMinutes(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
              </div>
            </div>
          </div>

          <div className="pt-3 border-t border-slate-800/80 space-y-2.5 text-xs text-[#CBD5E1]">
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canManage}
                checked={alertOnTemp}
                onChange={(e) => setAlertOnTemp(e.target.checked)}
                className="accent-[#F97316]"
              />
              {dict.telegram.ruleTemp}
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canManage}
                checked={alertOnPower}
                onChange={(e) => setAlertOnPower(e.target.checked)}
                className="accent-[#14B8A6]"
              />
              {dict.telegram.rulePower}
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canManage}
                checked={autoShutdown}
                onChange={(e) => setAutoShutdown(e.target.checked)}
                className="accent-[#F59E0B]"
              />
              <span>
                {dict.telegram.ruleAutoShutdownPrefix}
                <span className="font-mono">shutdown -h now</span>
                {dict.telegram.ruleAutoShutdownSuffix}
              </span>
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canManage}
                checked={alertOnService}
                onChange={(e) => setAlertOnService(e.target.checked)}
                className="accent-[#14B8A6]"
              />
              {dict.telegram.ruleService}
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canManage}
                checked={alertOnFastApi}
                onChange={(e) => setAlertOnFastApi(e.target.checked)}
                className="accent-[#14B8A6]"
              />
              {dict.telegram.ruleFastApi}
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canManage}
                checked={alertOnAuth}
                onChange={(e) => setAlertOnAuth(e.target.checked)}
                className="accent-[#14B8A6]"
              />
              {dict.telegram.ruleAuth}
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canManage}
                checked={alertOnSsh}
                onChange={(e) => setAlertOnSsh(e.target.checked)}
                className="accent-[#14B8A6]"
              />
              {dict.telegram.ruleSshAuth}
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                disabled={!canManage}
                checked={enableCommands}
                onChange={(e) => setEnableCommands(e.target.checked)}
                className="accent-[#14B8A6]"
              />
              {dict.telegram.ruleCommands}
            </label>
          </div>

          {canManage && (
            <div className="pt-2 flex justify-end">
              <button
                type="submit"
                disabled={saving}
                className="px-5 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 transition-colors"
              >
                {saving ? dict.common.saving : dict.telegram.saveConfig}
              </button>
            </div>
          )}
        </div>
      </form>

      {/* Interactive Bot Commands Reference */}
      <section className="surface-card rounded-xl p-6 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-white">{dict.telegram.commandsTitle}</h3>
          <span className="text-xs text-[#8A96A8]">{dict.telegram.commandsHint}</span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
          {[
            ['/estado', dict.telegram.cmdEstado],
            ['/energia', dict.telegram.cmdEnergia],
            ['/perfil ahorro|equilibrado|rendimiento', dict.telegram.cmdPerfil],
            ['/servicios', dict.telegram.cmdServicios],
            ['/reiniciar <servicio>', dict.telegram.cmdReiniciar],
            ['/fastapi', dict.telegram.cmdFastapi],
            ['/restartapi <slug>', dict.telegram.cmdRestartapi],
            ['/openvpn', dict.telegram.cmdOpenvpn],
            ['/baules', dict.telegram.cmdBaules],
            ['/apagar confirmar', dict.telegram.cmdApagar],
            ['/ayuda', dict.telegram.cmdAyuda],
          ].map(([cmd, desc]) => (
            <div
              key={cmd}
              className="px-3 py-2.5 rounded-lg bg-[#0D1117] border border-slate-800/70 space-y-0.5"
            >
              <div className="font-mono text-[#5EEAD4]">{cmd}</div>
              <div className="text-[#8A96A8]">{desc}</div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
