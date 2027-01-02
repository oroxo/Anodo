import React, { useCallback, useEffect, useState } from 'react';
import {
  Battery,
  BatteryCharging,
  BatteryWarning,
  Gauge,
  Leaf,
  Power,
  RefreshCw,
  Zap,
} from 'lucide-react';
import type { PowerProfileId, PowerStatusResponse } from '../../types/index.ts';
import { apiFetch } from '../../services/api.ts';
import { formatDateTime } from '../../utils/format.ts';
import { useI18n } from '../../i18n/I18nContext.tsx';

interface PowerViewProps {
  token: string;
  canManage: boolean;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

const PROFILE_META: {
  id: PowerProfileId;
  labelKey: 'saverLabel' | 'balancedLabel' | 'perfLabel';
  descKey: 'saverDesc' | 'balancedDesc' | 'perfDesc';
  icon: typeof Leaf;
  accent: string;
}[] = [
  {
    id: 'power-saver',
    labelKey: 'saverLabel',
    descKey: 'saverDesc',
    icon: Leaf,
    accent: 'text-[#34D399]',
  },
  {
    id: 'balanced',
    labelKey: 'balancedLabel',
    descKey: 'balancedDesc',
    icon: Gauge,
    accent: 'text-[#5EEAD4]',
  },
  {
    id: 'performance',
    labelKey: 'perfLabel',
    descKey: 'perfDesc',
    icon: Zap,
    accent: 'text-[#FBBF24]',
  },
];

function formatDurationShort(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function PowerView({ token, canManage, onNotify }: PowerViewProps) {
  const { dict, locale, fmt } = useI18n();
  const [status, setStatus] = useState<PowerStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState<PowerProfileId | null>(null);

  const [lowPct, setLowPct] = useState(20);
  const [criticalPct, setCriticalPct] = useState(10);
  const [autoShutdown, setAutoShutdown] = useState(false);
  const [alertDisconnect, setAlertDisconnect] = useState(true);
  const [savingSettings, setSavingSettings] = useState(false);

  const [confirmShutdown, setConfirmShutdown] = useState(false);
  const [shutdownReason, setShutdownReason] = useState(dict.power.defaultReason);
  const [shuttingDown, setShuttingDown] = useState(false);

  const applyStatus = useCallback((next: PowerStatusResponse) => {
    setStatus(next);
    if (next.rules) {
      setLowPct(next.rules.batteryLowThresholdPercent);
      setCriticalPct(next.rules.batteryCriticalThresholdPercent);
      setAutoShutdown(next.rules.autoShutdownOnCriticalBattery);
      setAlertDisconnect(next.rules.alertOnPowerDisconnect);
    }
  }, []);

  const loadPower = useCallback(async () => {
    try {
      const res = await apiFetch<PowerStatusResponse>('/api/power', { token });
      applyStatus(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.power.errLoad, 'error');
    } finally {
      setLoading(false);
    }
  }, [token, applyStatus, onNotify, dict.power.errLoad]);

  useEffect(() => {
    void loadPower();
  }, [loadPower]);

  async function handleSelectProfile(profile: PowerProfileId) {
    if (!canManage) return;
    setSwitching(profile);
    try {
      const res = await apiFetch<
        PowerStatusResponse | { message?: string; status: PowerStatusResponse }
      >('/api/power/profile', {
        method: 'PUT',
        token,
        body: { profile },
      });
      const nextStatus = 'status' in res && res.status ? res.status : (res as PowerStatusResponse);
      applyStatus(nextStatus);
      const profileMeta = PROFILE_META.find((m) => m.id === profile);
      const profileLabel = profileMeta ? dict.power[profileMeta.labelKey] : profile;
      const msg =
        'message' in res && res.message
          ? res.message
          : fmt(dict.power.profileChanged, { profile: profileLabel });
      onNotify(msg, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.power.errProfile, 'error');
    } finally {
      setSwitching(null);
    }
  }

  async function handleSaveBatterySettings(e: React.FormEvent) {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const next = await apiFetch<PowerStatusResponse>('/api/power/settings', {
        method: 'PUT',
        token,
        body: {
          batteryLowThresholdPercent: lowPct,
          batteryCriticalThresholdPercent: criticalPct,
          autoShutdownOnCriticalBattery: autoShutdown,
          alertOnPowerDisconnect: alertDisconnect,
        },
      });
      applyStatus(next);
      onNotify(dict.power.savedSettings, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.power.errSettings, 'error');
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleShutdown() {
    setShuttingDown(true);
    try {
      const res = await apiFetch<{ message: string }>('/api/power/shutdown', {
        method: 'POST',
        token,
        body: { confirm: true, reason: shutdownReason },
      });
      setConfirmShutdown(false);
      onNotify(res.message, 'info');
    } catch (err) {
      setConfirmShutdown(false);
      onNotify(err instanceof Error ? err.message : dict.power.errShutdown, 'error');
    } finally {
      setShuttingDown(false);
    }
  }

  if (loading || !status) {
    return <div className="surface-card rounded-2xl h-72 animate-pulse" />;
  }

  const battery = status.battery.current;
  const isDischarging = battery.detected && battery.state === 'discharging';
  const isCharging = battery.detected && battery.state === 'charging';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">{dict.power.title}</h2>
          <p className="text-sm text-[#8A96A8] mt-0.5">{dict.power.subtitle}</p>
        </div>

        <button
          onClick={() => void loadPower()}
          className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white transition-colors whitespace-nowrap"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          {dict.common.refresh}
        </button>
      </div>

      {/* Host Power Backend Summary */}
      <div className="surface-card rounded-2xl px-5 py-3.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[#8A96A8]">
        <span>
          {dict.power.controller}{' '}
          <strong className="font-mono text-white">
            {status.backend === 'none' ? dict.common.unavailable : status.backend}
          </strong>
        </span>
        {status.cpuGovernor && (
          <>
            <span aria-hidden="true">·</span>
            <span>
              {dict.power.governor}{' '}
              <strong className="font-mono text-white">{status.cpuGovernor}</strong>
            </span>
          </>
        )}
        {status.cpuFreq && (
          <>
            <span aria-hidden="true">·</span>
            <span>
              {dict.power.cpuFreqLabel}{' '}
              <strong
                className={status.cpuFreq.adjustable ? 'text-[#5EEAD4]' : 'text-[#FBBF24]'}
              >
                {status.cpuFreq.adjustable
                  ? dict.power.cpuFreqAdjustable
                  : dict.power.cpuFreqFixed}
              </strong>
              {status.cpuFreq.driver && (
                <span className="font-mono text-[#CBD5E1]"> ({status.cpuFreq.driver})</span>
              )}
              {status.cpuFreq.minMhz != null && status.cpuFreq.maxMhz != null && (
                <span className="font-mono text-[#94A3B8]">
                  {' '}
                  {status.cpuFreq.minMhz}–{status.cpuFreq.maxMhz} MHz
                  {status.cpuFreq.currentMhz != null
                    ? ` (${status.cpuFreq.currentMhz} MHz)`
                    : ''}
                </span>
              )}
            </span>
          </>
        )}
        <span aria-hidden="true">·</span>
        <span>
          {dict.power.shutdownStatus}{' '}
          <strong className={status.canShutdown ? 'text-[#5EEAD4]' : 'text-[#FBBF24]'}>
            {status.canShutdown ? dict.power.shutdownEnabled : dict.power.shutdownNoticeOnly}
          </strong>
        </span>
      </div>

      {/* Power Profiles Selector */}
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-white">{dict.power.profileTitle}</h3>
        {status.backend === 'none' && (
          <div className="surface-card rounded-2xl px-5 py-3.5 text-xs text-[#94A3B8] leading-relaxed">
            <span className="text-[#FBBF24] font-medium">{dict.power.noBackendTitle}</span>{' '}
            {dict.power.noBackendBody}{' '}
            <span className="font-mono text-white">powerprofilesctl</span>,{' '}
            <span className="font-mono text-white">tuned-adm</span> {dict.power.or}{' '}
            <span className="font-mono text-white">cpufreq</span>.
          </div>
        )}
        {status.cpuFreq && !status.cpuFreq.adjustable && (
          <div className="surface-card rounded-2xl px-5 py-3.5 border border-[#F59E0B]/30 text-xs text-[#94A3B8] leading-relaxed">
            <span className="text-[#FBBF24] font-medium">{dict.power.cpuFreqNoticeTitle}</span>{' '}
            {dict.power.cpuFreqNoticeBody}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {PROFILE_META.map((p) => {
            const Icon = p.icon;
            const active = status.currentProfile === p.id;
            const supported =
              status.backend !== 'none' &&
              (status.availableProfiles.length === 0 || status.availableProfiles.includes(p.id));
            return (
              <button
                key={p.id}
                type="button"
                disabled={!canManage || !supported || switching !== null}
                onClick={() => void handleSelectProfile(p.id)}
                className={`surface-card rounded-2xl p-5 text-left transition-colors flex flex-col gap-3 disabled:opacity-55 ${
                  active
                    ? 'border-[#14B8A6]/60 bg-[#14B8A6]/6'
                    : 'hover:border-slate-600/80'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Icon className={`w-4 h-4 ${p.accent}`} />
                    <span className="text-sm font-semibold text-white">
                      {dict.power[p.labelKey]}
                    </span>
                  </div>
                  {active && (
                    <span className="text-[11px] font-medium text-[#5EEAD4]">
                      {dict.power.activeBadge}
                    </span>
                  )}
                  {switching === p.id && (
                    <span className="text-[11px] font-medium text-[#FBBF24]">
                      {dict.power.applying}
                    </span>
                  )}
                </div>
                <p className="text-xs text-[#8A96A8] leading-relaxed">{dict.power[p.descKey]}</p>
              </button>
            );
          })}
        </div>
      </section>

      {/* Battery / UPS Thresholds & Stats (only shown when a battery or UPS is detected) */}
      {battery.detected && (
        <section className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          <form onSubmit={handleSaveBatterySettings} className="surface-card rounded-2xl p-6 space-y-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                {isDischarging ? (
                  <BatteryWarning className="w-4 h-4 text-[#F59E0B]" />
                ) : isCharging ? (
                  <BatteryCharging className="w-4 h-4 text-[#14B8A6]" />
                ) : (
                  <Battery className="w-4 h-4 text-[#5EEAD4]" />
                )}
                <h3 className="text-sm font-semibold text-white">
                  {dict.power.batteryProtectionTitle}
                </h3>
              </div>
              <span className="font-mono text-sm tabular-nums text-white">
                {battery.percent !== null ? `${battery.percent.toFixed(0)}%` : '—'}
              </span>
            </div>

            <div className="space-y-4">
              <div>
                <div className="flex justify-between text-xs mb-1.5">
                  <span className="text-[#CBD5E1]">{dict.power.lowBatteryWarn}</span>
                  <span className="font-mono tabular-nums text-[#FBBF24]">{lowPct}%</span>
                </div>
                <input
                  type="range"
                  min={5}
                  max={90}
                  disabled={!canManage}
                  value={lowPct}
                  onChange={(e) => setLowPct(Number(e.target.value))}
                  className="w-full accent-[#F59E0B]"
                />
              </div>

              <div>
                <div className="flex justify-between text-xs mb-1.5">
                  <span className="text-[#CBD5E1]">{dict.power.criticalShutdownPct}</span>
                  <span className="font-mono tabular-nums text-[#F87171]">{criticalPct}%</span>
                </div>
                <input
                  type="range"
                  min={2}
                  max={50}
                  disabled={!canManage}
                  value={criticalPct}
                  onChange={(e) => setCriticalPct(Number(e.target.value))}
                  className="w-full accent-[#EF4444]"
                />
              </div>

              <div className="space-y-2.5 pt-2 border-t border-white/[0.08] text-xs text-[#CBD5E1]">
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canManage}
                    checked={alertDisconnect}
                    onChange={(e) => setAlertDisconnect(e.target.checked)}
                    className="accent-[#14B8A6]"
                  />
                  {dict.power.alertDisconnectLabel}
                </label>
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canManage}
                    checked={autoShutdown}
                    onChange={(e) => setAutoShutdown(e.target.checked)}
                    className="accent-[#EF4444]"
                  />
                  {fmt(dict.power.autoShutdownLabel, { pct: criticalPct })}
                </label>
              </div>
            </div>

            {canManage && (
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={savingSettings}
                  className="px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 transition-colors"
                >
                  {savingSettings ? dict.common.saving : dict.power.saveThresholds}
                </button>
              </div>
            )}
          </form>

          <div className="surface-card rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">{dict.power.dischargeHistory}</h3>
              <span className="text-xs font-mono tabular-nums text-[#8A96A8]">
                {fmt(dict.power.historyMeta, {
                  cycles: status.battery.totalCycles,
                  max: formatDurationShort(status.battery.maxDurationSeconds),
                })}
              </span>
            </div>

            {status.battery.sessions.length === 0 ? (
              <div className="py-10 text-center text-xs text-[#8A96A8]">
                {dict.power.noDischarges}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-white/[0.08] text-[#8A96A8]">
                      <th className="text-left font-medium pb-2">{dict.power.colDisconnect}</th>
                      <th className="text-right font-medium pb-2">{dict.power.colCharge}</th>
                      <th className="text-right font-medium pb-2">{dict.power.colDuration}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06] font-mono tabular-nums">
                    {status.battery.sessions.slice(0, 6).map((s) => (
                      <tr key={s.id}>
                        <td className="py-2 text-[#CBD5E1] whitespace-nowrap">
                          {formatDateTime(s.disconnectedAt, locale)}
                        </td>
                        <td className="py-2 text-right text-[#A5B4C7]">
                          {s.startPercent ?? '—'}% → {s.endPercent ?? s.minPercent ?? '—'}%
                        </td>
                        <td className="py-2 text-right text-white">
                          {formatDurationShort(s.durationSeconds)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Controlled Host Shutdown */}
      <section className="surface-card rounded-2xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Power className="w-4 h-4 text-[#F87171]" />
              <h3 className="text-sm font-semibold text-white">{dict.power.hostShutdownTitle}</h3>
            </div>
            <p className="text-xs text-[#8A96A8] mt-1">{dict.power.hostShutdownDesc}</p>
          </div>
          {canManage && !confirmShutdown && (
            <button
              onClick={() => setConfirmShutdown(true)}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-[#EF4444]/40 text-[#FCA5A5] hover:bg-[#EF4444]/10 transition-colors whitespace-nowrap"
            >
              {dict.power.shutdownBtn}
            </button>
          )}
        </div>

        {confirmShutdown && canManage && (
          <div className="pt-4 border-t border-white/[0.08] space-y-3">
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.power.reasonLabel}
              </label>
              <input
                value={shutdownReason}
                onChange={(e) => setShutdownReason(e.target.value)}
                className="w-full max-w-md px-3 py-2 text-xs rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#EF4444]"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                disabled={shuttingDown}
                onClick={() => void handleShutdown()}
                className="px-4 py-2 text-xs font-medium rounded-lg bg-[#EF4444] text-white hover:bg-[#DC2626] disabled:opacity-60 transition-colors"
              >
                {shuttingDown ? dict.power.sendingNotice : dict.power.confirmShutdown}
              </button>
              <button
                onClick={() => setConfirmShutdown(false)}
                className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white"
              >
                {dict.common.cancel}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
