import { Menu, Settings } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext.tsx';
import { ROUTE_MAP, type TabId } from '../routes.ts';
import type { TelemetrySnapshot } from '../types/index.ts';
import { PWAInstallButton } from './PWAInstallButton.tsx';

interface AppHeaderProps {
  activeTab: TabId;
  telemetry: TelemetrySnapshot | null;
  wsState: 'connecting' | 'connected' | 'reconnecting';
  onOpenMobileMenu: () => void;
  onOpenSettings: () => void;
}

export function AppHeader({
  activeTab,
  telemetry,
  wsState,
  onOpenMobileMenu,
  onOpenSettings,
}: AppHeaderProps) {
  const { dict, fmt } = useI18n();
  const currentTabLabel = dict.nav[activeTab] || dict.nav.overview;
  const currentGroupKey = ROUTE_MAP[activeTab]?.group || 'principal';
  const currentGroupLabel = dict.navGroups[currentGroupKey];

  return (
    <header className="glass-header sticky top-0 z-20 min-h-16 pt-[env(safe-area-inset-top)] px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4">
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          className="lg:hidden p-2 -ml-1 rounded-lg text-[#94A3B8] hover:text-white hover:bg-white/[0.07] transition-colors"
          onClick={onOpenMobileMenu}
          aria-label={dict.common.openMenu}
        >
          <Menu className="w-5 h-5" />
        </button>
        <div className="flex items-center gap-2 text-sm truncate">
          <span className="text-[#7C8BA1] hidden md:inline whitespace-nowrap">
            {currentGroupLabel}
          </span>
          <span className="text-slate-600 hidden md:inline" aria-hidden="true">
            /
          </span>
          <h1 className="font-display font-semibold text-white whitespace-nowrap text-base tracking-tight">
            {currentTabLabel}
          </h1>
        </div>
      </div>

      <div className="flex items-center gap-2.5 sm:gap-4 text-xs shrink-0">
        <PWAInstallButton compact />
        {telemetry?.battery.detected && telemetry.battery.percent !== null && (
          <span className="hidden sm:inline font-mono tabular-nums text-[#CBD5E1] whitespace-nowrap">
            {fmt(dict.common.batteryShort, { percent: telemetry.battery.percent.toFixed(0) })}
            {telemetry.battery.state === 'discharging' ? dict.common.dischargingAbbr : ''}
          </span>
        )}
        <span className="inline-flex items-center gap-1.5 text-[#94A3B8] whitespace-nowrap">
          <span
            className={`inline-block w-2 h-2 rounded-full ${
              wsState === 'connected' ? 'bg-[#14B8A6]' : 'bg-[#F59E0B]'
            }`}
            aria-hidden="true"
          />
          <span className="hidden sm:inline">
            {wsState === 'connected' ? dict.common.live : dict.common.reconnecting}
          </span>
        </span>
        {telemetry && (
          <span className="hidden md:inline font-mono tabular-nums text-[#7C8BA1] whitespace-nowrap">
            {telemetry.host.hostname}
          </span>
        )}
        <button
          type="button"
          onClick={onOpenSettings}
          title={dict.settings.openSettings}
          aria-label={dict.settings.openSettings}
          className="p-2 rounded-lg text-[#94A3B8] hover:text-white hover:bg-white/[0.07] transition-colors"
        >
          <Settings className="w-4 h-4" />
        </button>
      </div>
    </header>
  );
}
