import { useEffect, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { GLASS_TOOLTIP_STYLE, GrowingChartFrame } from '../../components/charts/GrowingChartFrame.tsx';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Battery,
  BatteryCharging,
  BatteryWarning,
  Cpu,
  HardDrive,
  MemoryStick,
  Clock,
  Network,
  Thermometer,
} from 'lucide-react';
import type {
  BatterySummary,
  FastApiInstance,
  ServerEvent,
  ServiceRecord,
  TelemetrySnapshot,
} from '../../types/index.ts';
import {
  computeMemoryBreakdown,
  formatBytes,
  formatCpuFreq,
  formatDateTime,
  formatTimeShort,
  formatUptime,
} from '../../utils/format.ts';
import { useI18n } from '../../i18n/I18nContext.tsx';
import type { TranslationDict } from '../../i18n/translations.ts';

interface OverviewViewProps {
  telemetry: TelemetrySnapshot | null;
  batterySummary: BatterySummary | null;
  services: ServiceRecord[];
  fastapiApps: FastApiInstance[];
  events: ServerEvent[];
  onNavigate: (
    tab:
      | 'overview'
      | 'services'
      | 'fastapi'
      | 'files'
      | 'vaults'
      | 'power'
      | 'openvpn'
      | 'hosts'
      | 'telegram'
      | 'events'
      | 'access'
  ) => void;
}

function getLevelMeta(
  level: ServerEvent['level'],
  dict: TranslationDict
): { label: string; colorClass: string } {
  switch (level) {
    case 'critical':
      return { label: dict.levels.critical, colorClass: 'text-[#F87171]' };
    case 'error':
      return { label: dict.levels.error, colorClass: 'text-[#FB7185]' };
    case 'warning':
      return { label: dict.levels.warning, colorClass: 'text-[#FBBF24]' };
    default:
      return { label: dict.levels.info, colorClass: 'text-[#5EEAD4]' };
  }
}

function batteryStateLabel(
  state: BatterySummary['current']['state'],
  dict: TranslationDict
): string {
  switch (state) {
    case 'charging':
      return dict.overview.batCharging;
    case 'discharging':
      return dict.overview.batDischarging;
    case 'full':
      return dict.overview.batFull;
    case 'ac_online':
      return dict.overview.batAcOnline;
    case 'not_detected':
      return dict.overview.batNotDetected;
    default:
      return dict.overview.batUnknown;
  }
}

function formatDurationShort(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatRate(bytesPerSec: number): string {
  const safe = Number.isFinite(bytesPerSec) && bytesPerSec > 0 ? bytesPerSec : 0;
  return `${formatBytes(safe)}/s`;
}

export function OverviewView({
  telemetry,
  batterySummary,
  services,
  fastapiApps,
  events,
  onNavigate,
}: OverviewViewProps) {
  const { dict, locale, fmt } = useI18n();
  const [perfWide, setPerfWide] = useState(false);
  const [animateCharts, setAnimateCharts] = useState(true);

  useEffect(() => {
    const timer = window.setTimeout(() => setAnimateCharts(false), 900);
    return () => window.clearTimeout(timer);
  }, []);

  if (!telemetry) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="surface-card rounded-2xl h-32" />
          ))}
        </div>
        <div className="surface-card rounded-2xl h-80" />
      </div>
    );
  }

  const { cpu, memory, disks, host, history, battery, temperature, network } = telemetry;
  const networkInterfaces = network?.interfaces ?? [];
  const rootDisk = disks.find((d) => d.mount === '/') || disks[0];
  const memBreakdown = computeMemoryBreakdown(memory);
  const coreData = cpu.cores.map((pct, index) => ({
    core: `C${index}`,
    usage: pct,
  }));

  const activeServicesCount = services.filter((s) => s.state === 'active').length;
  const runningFastApiCount = fastapiApps.filter((a) => a.state === 'running').length;
  const isDischarging = battery.detected && battery.state === 'discharging';
  const isCharging = battery.detected && battery.state === 'charging';
  const hasTemperature = Boolean(temperature?.detected && typeof temperature.celsius === 'number');
  const tempCelsius = hasTemperature ? (temperature.celsius as number) : 0;
  const tempScaleMax =
    temperature?.criticalCelsius ?? temperature?.maxCelsius ?? 100;
  const tempBarPct = Math.max(0, Math.min(100, (tempCelsius / Math.max(1, tempScaleMax)) * 100));
  const isTempHot =
    tempCelsius >= 80 ||
    (temperature?.maxCelsius != null && tempCelsius >= temperature.maxCelsius) ||
    (temperature?.criticalCelsius != null && tempCelsius >= temperature.criticalCelsius - 10);
  const isTempWarm = !isTempHot && tempCelsius >= 65;
  const tempColorClass = isTempHot
    ? 'text-[#EF4444]'
    : isTempWarm
      ? 'text-[#F59E0B]'
      : 'text-[#14B8A6]';
  const tempBarBgClass = isTempHot
    ? 'bg-[#EF4444]'
    : isTempWarm
      ? 'bg-[#F59E0B]'
      : 'bg-[#14B8A6]';
  const tempStateLabel = isTempHot
    ? dict.overview.tempHot
    : isTempWarm
      ? dict.overview.tempWarm
      : dict.overview.tempNormal;

  return (
    <div className="space-y-6">
      {/* KPI Strip */}
      <section
        className={`grid grid-cols-1 sm:grid-cols-2 ${
          hasTemperature ? 'lg:grid-cols-3 xl:grid-cols-5' : 'xl:grid-cols-4'
        } gap-4`}
      >
        <div className="surface-card surface-card-interactive rounded-2xl p-5 flex flex-col gap-3 min-w-0">
          <div className="flex items-center justify-between gap-2 text-xs text-[#94A3B8]">
            <span className="truncate font-medium">{dict.overview.cpuUsage}</span>
            <Cpu className="w-4 h-4 text-[#14B8A6] shrink-0" />
          </div>
          <div className="flex flex-col gap-1 min-w-0">
            <div className="min-h-[2rem] flex items-end">
              <span className="text-[28px] 2xl:text-3xl font-semibold font-mono tabular-nums text-white leading-none tracking-tight">
                {cpu.usagePercent.toFixed(1)}%
              </span>
            </div>
            <span className="text-xs font-mono tabular-nums text-[#8A96A8] truncate">
              {fmt(cpu.coreCount === 1 ? dict.overview.coreSingular : dict.overview.cores, {
                count: cpu.coreCount,
              })}
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
            <div
              className="bar-grow h-full rounded-full bg-gradient-to-r from-[#14B8A6] to-[#5EEAD4] transition-[width] duration-300"
              style={{ width: `${Math.min(100, cpu.usagePercent)}%` }}
            />
          </div>
          <p className="mt-auto text-xs text-[#94A3B8] font-mono tabular-nums leading-snug">
            {fmt(dict.overview.cpuFreq, { freq: formatCpuFreq(cpu.freqMhz) })}
          </p>
        </div>

        <div className="surface-card surface-card-interactive rounded-2xl p-5 flex flex-col gap-3 min-w-0">
          <div className="flex items-center justify-between gap-2 text-xs text-[#94A3B8]">
            <span className="truncate font-medium">{dict.overview.memoryRam}</span>
            <MemoryStick className="w-4 h-4 text-[#38BDF8] shrink-0" />
          </div>
          <div className="flex flex-col gap-1 min-w-0">
            <div className="min-h-[2rem] flex items-end">
              <span className="text-[28px] 2xl:text-3xl font-semibold font-mono tabular-nums text-white leading-none tracking-tight">
                {memBreakdown.usedPercent.toFixed(1)}%
              </span>
            </div>
            <span className="text-xs font-mono tabular-nums text-[#8A96A8] truncate">
              {formatBytes(memBreakdown.usedBytes)}
            </span>
          </div>
          <div
            className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden flex"
            title={`${fmt(dict.overview.ramUsedShort, { value: `${formatBytes(memBreakdown.usedBytes)} (${memBreakdown.usedPercent.toFixed(1)}%)` })} · ${fmt(dict.overview.ramCacheShort, { value: `${formatBytes(memBreakdown.cacheBytes)} (${memBreakdown.cachePercent.toFixed(1)}%)` })} · ${fmt(dict.overview.ramFreeFull, { pct: memBreakdown.freePercent.toFixed(1), free: formatBytes(memBreakdown.freeBytes) })}`}
          >
            <div
              className="bar-grow h-full bg-[#38BDF8] transition-[width] duration-300"
              style={{ width: `${Math.min(100, memBreakdown.usedPercent)}%` }}
            />
            <div
              className="bar-grow h-full bg-[#818CF8] transition-[width] duration-300"
              style={{
                width: `${Math.min(
                  Math.max(0, 100 - memBreakdown.usedPercent),
                  memBreakdown.cachePercent
                )}%`,
              }}
            />
          </div>
          <div className="mt-auto space-y-1 text-[11px] font-mono tabular-nums leading-snug text-[#8A96A8]">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-[#38BDF8] shrink-0" />
                {fmt(dict.overview.ramUsedShort, { value: `${memBreakdown.usedPercent.toFixed(1)}%` })}
              </span>
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-[#818CF8] shrink-0" />
                {fmt(dict.overview.ramCacheShort, { value: `${memBreakdown.cachePercent.toFixed(1)}%` })}
              </span>
            </div>
            <p className="text-xs text-[#94A3B8]">
              {fmt(dict.overview.ramTotalShort, { total: formatBytes(memory.totalBytes) })} ·{' '}
              {fmt(dict.overview.ramFreeShort, { pct: memBreakdown.freePercent.toFixed(1) })}
            </p>
          </div>
        </div>

        <div className="surface-card surface-card-interactive rounded-2xl p-5 flex flex-col gap-3 min-w-0">
          <div className="flex items-center justify-between gap-2 text-xs text-[#94A3B8]">
            <span className="truncate font-medium">
              {fmt(dict.overview.storage, { mount: rootDisk?.mount || '/' })}
            </span>
            <HardDrive className="w-4 h-4 text-[#F59E0B] shrink-0" />
          </div>
          <div className="flex flex-col gap-1 min-w-0">
            <div className="min-h-[2rem] flex items-end">
              <span className="text-[28px] 2xl:text-3xl font-semibold font-mono tabular-nums text-white leading-none tracking-tight">
                {(rootDisk?.usagePercent ?? 0).toFixed(1)}%
              </span>
            </div>
            <span className="text-xs font-mono tabular-nums text-[#8A96A8] truncate">
              {rootDisk ? formatBytes(rootDisk.usedBytes) : '—'}
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
            <div
              className="bar-grow h-full rounded-full bg-gradient-to-r from-[#F59E0B] to-[#FCD34D] transition-[width] duration-300"
              style={{ width: `${Math.min(100, rootDisk?.usagePercent ?? 0)}%` }}
            />
          </div>
          <div className="mt-auto space-y-0.5 text-xs text-[#8A96A8] font-mono tabular-nums leading-snug">
            {rootDisk ? (
              <>
                <p>
                  {fmt(dict.overview.storageCapacity, {
                    total: formatBytes(rootDisk.totalBytes),
                  })}
                </p>
                <p className="text-[#94A3B8]">
                  {fmt(
                    disks.length === 1
                      ? dict.overview.storagePartitionSingular
                      : dict.overview.storagePartitionPlural,
                    { count: disks.length }
                  )}
                </p>
              </>
            ) : (
              <p>{dict.overview.noPartitions}</p>
            )}
          </div>
        </div>

        {hasTemperature && (
          <div className="surface-card surface-card-interactive rounded-2xl p-5 flex flex-col gap-3 min-w-0">
            <div className="flex items-center justify-between gap-2 text-xs text-[#94A3B8]">
              <span className="truncate font-medium">{dict.overview.temperatureTitle}</span>
              <Thermometer className={`w-4 h-4 shrink-0 ${tempColorClass}`} />
            </div>
            <div className="flex flex-col gap-1 min-w-0">
              <div className="min-h-[2rem] flex items-end">
                <span className="text-[28px] 2xl:text-3xl font-semibold font-mono tabular-nums text-white leading-none tracking-tight">
                  {tempCelsius.toFixed(1)}°C
                </span>
              </div>
              <span className={`text-xs font-medium truncate ${tempColorClass}`}>
                {tempStateLabel}
              </span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
              <div
                className={`bar-grow h-full rounded-full transition-[width] duration-300 ${tempBarBgClass}`}
                style={{ width: `${tempBarPct}%` }}
              />
            </div>
            <p
              className="mt-auto text-xs text-[#8A96A8] font-mono tabular-nums leading-snug truncate"
              title={temperature.sensorName || undefined}
            >
              {temperature.maxCelsius != null && temperature.criticalCelsius != null
                ? fmt(dict.overview.tempMaxCrit, {
                    max: temperature.maxCelsius.toFixed(0),
                    crit: temperature.criticalCelsius.toFixed(0),
                  })
                : temperature.maxCelsius != null
                  ? fmt(dict.overview.tempMaxOnly, { max: temperature.maxCelsius.toFixed(0) })
                  : temperature.criticalCelsius != null
                    ? fmt(dict.overview.tempCritOnly, {
                        crit: temperature.criticalCelsius.toFixed(0),
                      })
                    : fmt(dict.overview.tempSensorSource, {
                        source: temperature.sensorName || temperature.source,
                      })}
            </p>
          </div>
        )}

        <div className="surface-card surface-card-interactive rounded-2xl p-5 flex flex-col gap-3 min-w-0">
          <div className="flex items-center justify-between gap-2 text-xs text-[#94A3B8]">
            <span className="truncate font-medium">{dict.overview.hostActivity}</span>
            <Clock className="w-4 h-4 text-[#94A3B8] shrink-0" />
          </div>
          <div className="flex flex-col gap-1 min-w-0">
            <div className="min-h-[2rem] flex items-end">
              <span className="text-xl xl:text-[22px] 2xl:text-2xl font-semibold font-mono tabular-nums text-white leading-none tracking-tight truncate">
                {formatUptime(host.uptimeSeconds)}
              </span>
            </div>
            <span className="text-xs font-mono text-[#8A96A8] truncate">{host.hostname}</span>
          </div>
          <div className="h-1.5 flex items-center" aria-hidden="true">
            <div className="w-full border-t border-white/[0.08]" />
          </div>
          <div className="mt-auto space-y-1">
            <p className="text-xs text-[#8A96A8] font-mono tabular-nums leading-snug truncate">
              {host.arch} · {host.primaryIp}
            </p>
            <p className="text-xs text-[#94A3B8] tabular-nums leading-snug">
              {fmt(dict.overview.servicesFastApiSummary, {
                active: activeServicesCount,
                total: services.length,
                fastapi: runningFastApiCount,
              })}
            </p>
          </div>
        </div>
      </section>

      {/* Primary Charts — Growable & Fullscreen-capable */}
      <section className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <GrowingChartFrame
          title={dict.overview.realtimePerformance}
          subtitle={fmt(dict.overview.samplingHint, { count: history.length })}
          defaultHeight={300}
          minHeight={210}
          maxHeight={680}
          allowWideToggle
          wide={perfWide}
          onToggleWide={() => setPerfWide((v) => !v)}
          className={perfWide ? 'xl:col-span-3' : 'xl:col-span-2'}
          legend={
            <div className="flex flex-wrap items-center gap-3.5 text-xs text-[#A5B4C7]">
              <span className="flex items-center gap-1.5">
                <span className="inline-block w-2.5 h-0.5 bg-[#14B8A6]" />
                {dict.overview.cpu}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="inline-block w-2.5 h-0.5 bg-[#38BDF8]" />
                {dict.overview.ram}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="inline-block w-2.5 h-0.5 bg-[#F59E0B]" />
                {dict.overview.disk}
              </span>
              {(hasTemperature ||
                history.some((pt) => typeof pt.temperatureCelsius === 'number')) && (
                <span className="flex items-center gap-1.5">
                  <span className="inline-block w-2.5 h-0.5 bg-[#F87171]" />
                  {dict.overview.temp}
                </span>
              )}
            </div>
          }
        >
          {() => (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart
                data={history}
                margin={{
                  top: 8,
                  right:
                    hasTemperature ||
                    history.some((pt) => typeof pt.temperatureCelsius === 'number')
                      ? 4
                      : 12,
                  left: -18,
                  bottom: 0,
                }}
              >
                <defs>
                  <linearGradient id="cpuFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#14B8A6" stopOpacity={0.34} />
                    <stop offset="95%" stopColor="#14B8A6" stopOpacity={0.01} />
                  </linearGradient>
                  <linearGradient id="memFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#38BDF8" stopOpacity={0.26} />
                    <stop offset="95%" stopColor="#38BDF8" stopOpacity={0.01} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
                <XAxis
                  dataKey="label"
                  stroke="#64748B"
                  tick={{ fill: '#8A96A8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                  tickLine={false}
                  axisLine={false}
                  minTickGap={28}
                />
                <YAxis
                  yAxisId="pct"
                  domain={[0, 100]}
                  stroke="#64748B"
                  tick={{ fill: '#8A96A8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                  tickLine={false}
                  axisLine={false}
                  tickFormatter={(v) => `${v}%`}
                />
                {(hasTemperature ||
                  history.some((pt) => typeof pt.temperatureCelsius === 'number')) && (
                  <YAxis
                    yAxisId="temp"
                    orientation="right"
                    domain={[0, 110]}
                    width={42}
                    stroke="#64748B"
                    tick={{ fill: '#F87171', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                    tickLine={false}
                    axisLine={false}
                    tickFormatter={(v) => `${v}°`}
                  />
                )}
                <Tooltip
                  contentStyle={GLASS_TOOLTIP_STYLE}
                  formatter={(value: unknown, name: unknown) => {
                    if (name === 'temperatureCelsius') {
                      return [`${Number(value).toFixed(1)}°C`, dict.overview.temp];
                    }
                    return [
                      `${Number(value).toFixed(1)}%`,
                      name === 'cpuPercent'
                        ? dict.overview.cpu
                        : name === 'memoryPercent'
                          ? dict.overview.ram
                          : dict.overview.disk,
                    ];
                  }}
                />
                <Area
                  yAxisId="pct"
                  type="monotone"
                  dataKey="cpuPercent"
                  stroke="#14B8A6"
                  strokeWidth={2}
                  fill="url(#cpuFill)"
                  isAnimationActive={animateCharts}
                  animationDuration={650}
                  animationEasing="ease-out"
                />
                <Area
                  yAxisId="pct"
                  type="monotone"
                  dataKey="memoryPercent"
                  stroke="#38BDF8"
                  strokeWidth={1.75}
                  fill="url(#memFill)"
                  isAnimationActive={animateCharts}
                  animationDuration={720}
                  animationEasing="ease-out"
                />
                <Area
                  yAxisId="pct"
                  type="monotone"
                  dataKey="diskPercent"
                  stroke="#F59E0B"
                  strokeWidth={1.5}
                  fill="none"
                  strokeDasharray="4 4"
                  isAnimationActive={animateCharts}
                  animationDuration={780}
                  animationEasing="ease-out"
                />
                {(hasTemperature ||
                  history.some((pt) => typeof pt.temperatureCelsius === 'number')) && (
                  <Area
                    yAxisId="temp"
                    type="monotone"
                    dataKey="temperatureCelsius"
                    stroke="#F87171"
                    strokeWidth={1.75}
                    fill="none"
                    connectNulls
                    isAnimationActive={animateCharts}
                    animationDuration={820}
                    animationEasing="ease-out"
                  />
                )}
              </AreaChart>
            </ResponsiveContainer>
          )}
        </GrowingChartFrame>

        {/* Per-Core CPU Utilization */}
        <GrowingChartFrame
          title={dict.overview.perCoreLoad}
          subtitle={cpu.model}
          defaultHeight={230}
          minHeight={170}
          maxHeight={560}
          className={perfWide ? 'xl:col-span-3' : ''}
          footer={
            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <div className="text-[#8A96A8]">{dict.overview.cacheBuffers}</div>
                <div className="font-mono tabular-nums text-white mt-0.5">
                  {formatBytes(memory.cachedBytes)}
                </div>
              </div>
              <div>
                <div className="text-[#8A96A8]">{dict.overview.swapUsed}</div>
                <div className="font-mono tabular-nums text-white mt-0.5">
                  {memory.swapTotalBytes > 0
                    ? `${formatBytes(memory.swapUsedBytes)} (${memory.swapPercent}%)`
                    : dict.overview.swapDisabled}
                </div>
              </div>
            </div>
          }
        >
          {() => (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={coreData} margin={{ top: 8, right: 4, left: -22, bottom: 0 }}>
                <defs>
                  <linearGradient id="coreBarFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#5EEAD4" stopOpacity={0.95} />
                    <stop offset="100%" stopColor="#14B8A6" stopOpacity={0.45} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
                <XAxis
                  dataKey="core"
                  stroke="#64748B"
                  tick={{ fill: '#8A96A8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                  tickLine={false}
                  axisLine={false}
                />
                <YAxis
                  domain={[0, 100]}
                  stroke="#64748B"
                  tick={{ fill: '#8A96A8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                  tickLine={false}
                  axisLine={false}
                />
                <Tooltip
                  cursor={{ fill: 'rgba(255,255,255,0.05)' }}
                  contentStyle={GLASS_TOOLTIP_STYLE}
                  formatter={(v: unknown) => [`${Number(v).toFixed(1)}%`, dict.overview.usage]}
                />
                <Bar
                  dataKey="usage"
                  fill="url(#coreBarFill)"
                  radius={[6, 6, 0, 0]}
                  isAnimationActive={true}
                  animationDuration={450}
                  animationEasing="ease-out"
                />
              </BarChart>
            </ResponsiveContainer>
          )}
        </GrowingChartFrame>
      </section>

      {/* Server Network Traffic */}
      <section className="surface-card rounded-2xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Network className="w-4 h-4 text-[#14B8A6] shrink-0" />
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-white">{dict.overview.netTitle}</h2>
              <p className="text-xs text-[#8A96A8] mt-0.5">{dict.overview.netSubtitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('hosts')}
            className="flex items-center gap-1.5 text-xs text-[#5EEAD4] hover:text-white transition-colors whitespace-nowrap"
          >
            {dict.overview.netOpenHosts}
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="glass-subtle rounded-xl px-4 py-3">
            <div className="flex items-center gap-1.5 text-[11px] text-[#94A3B8]">
              <ArrowDown className="w-3.5 h-3.5 text-[#14B8A6]" />
              <span>{dict.overview.netRx}</span>
            </div>
            <div className="text-lg font-semibold font-mono tabular-nums text-white mt-1">
              {formatRate(network?.rxBytesPerSec ?? 0)}
            </div>
          </div>
          <div className="glass-subtle rounded-xl px-4 py-3">
            <div className="flex items-center gap-1.5 text-[11px] text-[#94A3B8]">
              <ArrowUp className="w-3.5 h-3.5 text-[#38BDF8]" />
              <span>{dict.overview.netTx}</span>
            </div>
            <div className="text-lg font-semibold font-mono tabular-nums text-white mt-1">
              {formatRate(network?.txBytesPerSec ?? 0)}
            </div>
          </div>
          <div className="glass-subtle rounded-xl px-4 py-3">
            <div className="text-[11px] text-[#94A3B8]">{dict.overview.netTotalRx}</div>
            <div className="text-lg font-semibold font-mono tabular-nums text-[#CBD5E1] mt-1">
              {formatBytes(network?.totalRxBytes ?? 0)}
            </div>
          </div>
          <div className="glass-subtle rounded-xl px-4 py-3">
            <div className="text-[11px] text-[#94A3B8]">{dict.overview.netTotalTx}</div>
            <div className="text-lg font-semibold font-mono tabular-nums text-[#CBD5E1] mt-1">
              {formatBytes(network?.totalTxBytes ?? 0)}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-3 gap-6 items-start">
          <GrowingChartFrame
            compact
            title={dict.overview.netTitle}
            defaultHeight={215}
            minHeight={150}
            maxHeight={560}
            className="xl:col-span-2"
            legend={
              <div className="flex items-center gap-3 text-[11px] text-[#94A3B8]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block w-2 h-0.5 bg-[#14B8A6]" />
                  RX
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block w-2 h-0.5 bg-[#38BDF8]" />
                  TX
                </span>
              </div>
            }
          >
            {() => (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={history} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="netRxFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#14B8A6" stopOpacity={0.32} />
                      <stop offset="95%" stopColor="#14B8A6" stopOpacity={0.01} />
                    </linearGradient>
                    <linearGradient id="netTxFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#38BDF8" stopOpacity={0.26} />
                      <stop offset="95%" stopColor="#38BDF8" stopOpacity={0.01} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
                  <XAxis
                    dataKey="label"
                    stroke="#64748B"
                    tick={{ fill: '#8A96A8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                    tickLine={false}
                    axisLine={false}
                    minTickGap={28}
                  />
                  <YAxis
                    stroke="#64748B"
                    width={68}
                    tick={{ fill: '#8A96A8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                    tickLine={false}
                    axisLine={false}
                    tickFormatter={(v) => formatRate(Number(v))}
                  />
                  <Tooltip
                    contentStyle={GLASS_TOOLTIP_STYLE}
                    formatter={(value: unknown, name: unknown) => [
                      formatRate(Number(value)),
                      name === 'netRxBytesPerSec' ? dict.overview.netRx : dict.overview.netTx,
                    ]}
                  />
                  <Area
                    type="monotone"
                    dataKey="netRxBytesPerSec"
                    stroke="#14B8A6"
                    strokeWidth={2}
                    fill="url(#netRxFill)"
                    isAnimationActive={animateCharts}
                    animationDuration={650}
                    animationEasing="ease-out"
                  />
                  <Area
                    type="monotone"
                    dataKey="netTxBytesPerSec"
                    stroke="#38BDF8"
                    strokeWidth={1.75}
                    fill="url(#netTxFill)"
                    isAnimationActive={animateCharts}
                    animationDuration={720}
                    animationEasing="ease-out"
                  />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </GrowingChartFrame>

          <div className="overflow-x-auto">
            <div className="text-xs font-medium text-[#8A96A8] mb-2">
              {dict.overview.netInterfaces}
            </div>
            {networkInterfaces.length > 0 ? (
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-white/[0.08] text-[#8A96A8]">
                    <th className="text-left font-medium pb-2">IF</th>
                    <th className="text-right font-medium pb-2">RX</th>
                    <th className="text-right font-medium pb-2">TX</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.06] font-mono tabular-nums">
                  {networkInterfaces.slice(0, 6).map((iface) => (
                    <tr key={iface.name} className="hover:bg-slate-800/25">
                      <td className="py-2 text-white pr-2">{iface.name}</td>
                      <td className="py-2 text-right text-[#5EEAD4] whitespace-nowrap">
                        <div>{formatRate(iface.rxBytesPerSec)}</div>
                        <div className="text-[10px] text-[#64748B]">
                          {formatBytes(iface.rxBytes)}
                        </div>
                      </td>
                      <td className="py-2 text-right text-[#38BDF8] whitespace-nowrap">
                        <div>{formatRate(iface.txBytesPerSec)}</div>
                        <div className="text-[10px] text-[#64748B]">
                          {formatBytes(iface.txBytes)}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="py-6 text-xs text-[#8A96A8]">{dict.overview.netNoInterfaces}</p>
            )}
          </div>
        </div>
      </section>

      {/* Battery / UPS Summary & Discharge Duration Stats (only when detected) */}
      {battery.detected && (
        <section className="grid grid-cols-1 xl:grid-cols-3 gap-6">
          <div className="surface-card rounded-2xl p-6 flex flex-col justify-between gap-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">{dict.overview.batteryTitle}</h2>
              {isDischarging ? (
                <BatteryWarning className="w-4 h-4 text-[#F59E0B]" />
              ) : isCharging ? (
                <BatteryCharging className="w-4 h-4 text-[#14B8A6]" />
              ) : (
                <Battery className="w-4 h-4 text-[#94A3B8]" />
              )}
            </div>

            <div className="space-y-3">
              <div className="flex items-baseline gap-2.5">
                <span className="text-3xl font-semibold font-mono tabular-nums text-white">
                  {battery.percent !== null ? `${battery.percent.toFixed(0)}%` : '—'}
                </span>
                <span
                  className={`text-xs font-medium ${
                    isDischarging
                      ? 'text-[#FBBF24]'
                      : isCharging
                        ? 'text-[#5EEAD4]'
                        : 'text-[#94A3B8]'
                  }`}
                >
                  {batteryStateLabel(battery.state, dict)}
                </span>
              </div>

              {battery.percent !== null && (
                <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-[width] duration-300 ${
                      battery.percent <= 15
                        ? 'bg-[#EF4444]'
                        : isDischarging
                          ? 'bg-[#F59E0B]'
                          : 'bg-[#14B8A6]'
                    }`}
                    style={{ width: `${Math.min(100, battery.percent)}%` }}
                  />
                </div>
              )}

              <div className="grid grid-cols-2 gap-3 pt-2 text-xs">
                <div>
                  <div className="text-[#8A96A8]">{dict.overview.powerSupply}</div>
                  <div className="text-white mt-0.5">
                    {battery.acOnline === true
                      ? dict.overview.acConnected
                      : battery.acOnline === false
                        ? dict.overview.acDisconnected
                        : dict.overview.unknown}
                  </div>
                </div>
                <div>
                  <div className="text-[#8A96A8]">{dict.overview.estimatedRuntime}</div>
                  <div className="font-mono tabular-nums text-white mt-0.5">
                    {battery.estimatedMinutesLeft !== null
                      ? `${battery.estimatedMinutesLeft} min`
                      : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-[#8A96A8]">{dict.overview.powerVoltage}</div>
                  <div className="font-mono tabular-nums text-[#CBD5E1] mt-0.5">
                    {battery.powerWatts !== null ? `${battery.powerWatts} W` : '—'}
                    {battery.voltageVolts !== null ? ` · ${battery.voltageVolts} V` : ''}
                  </div>
                </div>
                <div>
                  <div className="text-[#8A96A8]">{dict.overview.source}</div>
                  <div className="font-mono text-[#CBD5E1] mt-0.5 truncate">
                    {battery.source} · {battery.deviceName || dict.overview.batteryDefault}
                  </div>
                </div>
              </div>
            </div>

            {batterySummary?.activeSession && (
              <div className="pt-3 border-t border-white/[0.08] text-xs text-[#FBBF24] font-mono tabular-nums">
                {fmt(dict.overview.onBatterySince, {
                  time: formatTimeShort(batterySummary.activeSession.disconnectedAt, locale),
                  duration: formatDurationShort(batterySummary.activeSession.durationSeconds),
                })}
              </div>
            )}
          </div>

          <div className="surface-card rounded-2xl p-6 xl:col-span-2 flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <div>
                <h2 className="text-base font-semibold text-white">
                  {dict.overview.dischargeStatsTitle}
                </h2>
                <p className="text-xs text-[#8A96A8] mt-0.5">
                  {dict.overview.dischargeStatsDesc}
                </p>
              </div>
              <div className="flex items-center gap-4 text-xs font-mono tabular-nums text-[#A5B4C7]">
                <span>{fmt(dict.overview.cycles, { count: batterySummary?.totalCycles ?? 0 })}</span>
                <span>
                  {fmt(dict.overview.average, {
                    duration: formatDurationShort(batterySummary?.avgDurationSeconds ?? 0),
                  })}
                </span>
                <span>
                  {fmt(dict.overview.max, {
                    duration: formatDurationShort(batterySummary?.maxDurationSeconds ?? 0),
                  })}
                </span>
              </div>
            </div>

            {batterySummary && batterySummary.sessions.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-white/[0.08] text-[#8A96A8]">
                      <th className="text-left font-medium pb-2">{dict.overview.colDisconnect}</th>
                      <th className="text-right font-medium pb-2">{dict.overview.colStartEnd}</th>
                      <th className="text-right font-medium pb-2">{dict.overview.colDuration}</th>
                      <th className="text-left font-medium pb-2 pl-4">{dict.overview.colOutcome}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06] font-mono tabular-nums">
                    {batterySummary.sessions.slice(0, 5).map((s) => (
                      <tr key={s.id} className="hover:bg-slate-800/25">
                        <td className="py-2 text-[#CBD5E1] whitespace-nowrap">
                          {formatDateTime(s.disconnectedAt, locale)}
                        </td>
                        <td className="py-2 text-right text-[#A5B4C7]">
                          {s.startPercent ?? '—'}% → {s.endPercent ?? s.minPercent ?? '—'}%
                        </td>
                        <td className="py-2 text-right text-white">
                          {formatDurationShort(s.durationSeconds)}
                        </td>
                        <td className="py-2 pl-4 font-sans">
                          <span
                            className={
                              s.reason === 'low_battery_shutdown'
                                ? 'text-[#F87171]'
                                : 'text-[#5EEAD4]'
                            }
                          >
                            {s.reason === 'low_battery_shutdown'
                              ? s.shutdownTriggered
                                ? dict.overview.outcomeShutdown
                                : dict.overview.outcomeCritical
                              : dict.overview.outcomeRestored}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="flex-1 flex items-center justify-center py-6 text-xs text-[#8A96A8]">
                {dict.overview.noBatterySessions}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Storage Partitions & Recent Events */}
      <section className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div className="surface-card rounded-2xl p-6">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-base font-semibold text-white">{dict.overview.partitionsTitle}</h2>
            <span className="text-xs font-mono text-[#8A96A8]">
              {host.platform} {host.release.split('-')[0]}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-white/[0.08] text-xs text-[#8A96A8]">
                  <th className="text-left font-medium pb-2.5">{dict.overview.colMount}</th>
                  <th className="text-left font-medium pb-2.5">{dict.overview.colFs}</th>
                  <th className="text-right font-medium pb-2.5">{dict.overview.colUsed}</th>
                  <th className="text-right font-medium pb-2.5">{dict.overview.colAvail}</th>
                  <th className="text-right font-medium pb-2.5">{dict.overview.colUse}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06] font-mono text-xs tabular-nums">
                {disks.slice(0, 6).map((disk) => (
                  <tr key={disk.mount} className="hover:bg-slate-800/25 transition-colors">
                    <td className="py-2.5 text-white">{disk.mount}</td>
                    <td className="py-2.5 text-[#8A96A8]">{disk.fsType}</td>
                    <td className="py-2.5 text-right text-[#CBD5E1]">
                      {formatBytes(disk.usedBytes)}
                    </td>
                    <td className="py-2.5 text-right text-[#8A96A8]">
                      {formatBytes(disk.availableBytes)}
                    </td>
                    <td className="py-2.5 text-right text-white">
                      <span
                        className={
                          disk.usagePercent >= 90
                            ? 'text-[#F87171]'
                            : disk.usagePercent >= 75
                              ? 'text-[#FBBF24]'
                              : 'text-[#5EEAD4]'
                        }
                      >
                        {disk.usagePercent.toFixed(1)}%
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-5 pt-4 border-t border-white/[0.08] flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[#8A96A8]">
            <span>
              {host.nodeVersion && !host.nodeVersion.toLowerCase().includes('python')
                ? `Python ${host.pythonVersion || dict.common.notDetected} (FastAPI)`
                : host.nodeVersion || `Python ${host.pythonVersion || dict.common.notDetected}`}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {host.initSystem === 'sysvinit'
                ? 'SysVinit'
                : host.initSystem === 'openrc'
                  ? 'OpenRC'
                  : 'systemd'}{' '}
              {host.serviceManagerAvailable ?? host.systemctlAvailable
                ? dict.common.available
                : dict.common.unavailable}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              PAM {host.pamtesterAvailable ? dict.common.available : dict.common.unavailable}
            </span>
          </div>
        </div>

        {/* Recent events preview */}
        <div className="surface-card rounded-2xl p-6 flex flex-col">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-base font-semibold text-white">{dict.overview.recentEvents}</h2>
            <button
              onClick={() => onNavigate('events')}
              className="flex items-center gap-1.5 text-xs text-[#14B8A6] hover:text-[#2DD4BF] transition-colors whitespace-nowrap"
            >
              {dict.overview.viewLog}
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="divide-y divide-white/[0.06] flex-1">
            {events.slice(0, 6).map((evt) => {
              const meta = getLevelMeta(evt.level, dict);
              return (
                <div key={evt.id} className="py-2.5 flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-xs">
                      <span className={`font-medium ${meta.colorClass}`}>{meta.label}</span>
                      <span className="text-slate-600" aria-hidden="true">·</span>
                      <span className="text-white font-medium truncate">{evt.action}</span>
                    </div>
                    <p className="text-xs text-[#8A96A8] mt-0.5 truncate">{evt.detail}</p>
                  </div>
                  <div className="text-right shrink-0 text-[11px] font-mono tabular-nums text-[#7C8BA1]">
                    <div>{formatTimeShort(evt.timestamp, locale)}</div>
                    <div className="text-[#64748B]">{evt.actor}</div>
                  </div>
                </div>
              );
            })}
            {events.length === 0 && (
              <p className="py-8 text-center text-xs text-[#8A96A8]">
                {dict.overview.noEvents}
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
