import { useState } from 'react';
import {
  AppContent,
  AppHeader,
  AppMobileNav,
  AppSidebar,
  AppUpdateBanner,
  OfflineIndicator,
  UserSettingsModal,
} from '../components/index.ts';
import type { TabId } from '../routes.ts';
import type {
  AuthSessionUser,
  BatterySummary,
  FastApiInstance,
  Permission,
  RemoteHost,
  ServerEvent,
  ServiceRecord,
  SystemCapabilities,
  TelemetrySnapshot,
  UserFilePrefs,
} from '../types/index.ts';

interface DefaultLayoutProps {
  token: string;
  user: AuthSessionUser;
  activeTab: TabId;
  telemetry: TelemetrySnapshot | null;
  batterySummary: BatterySummary | null;
  services: ServiceRecord[];
  fastapiApps: FastApiInstance[];
  events: ServerEvent[];
  remoteHosts: RemoteHost[] | null;
  capabilities: SystemCapabilities | null;
  wsState: 'connecting' | 'connected' | 'reconnecting';
  fileInitialPath: string;
  filePrefs: UserFilePrefs;
  settingsOpen: boolean;
  toast: { message: string; tone: 'info' | 'error' } | null;
  hasPerm: (perm: Permission) => boolean;
  onSelectTab: (tab: TabId) => void;
  onOpenSettings: () => void;
  onCloseSettings: () => void;
  onUserUpdated: (updated: AuthSessionUser) => void;
  onLogout: () => void;
  onRefreshServices: () => void;
  onRefreshFastApi: () => void;
  onHostsChanged: (hosts: RemoteHost[]) => void;
  onOpenVaultInFiles: (relPath: string) => void;
  onUpdateFilePrefs: (next: Partial<UserFilePrefs>) => Promise<void>;
  onCurrentUserLanguageChanged: (nextLang: 'es' | 'en') => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

export function DefaultLayout({
  token,
  user,
  activeTab,
  telemetry,
  batterySummary,
  services,
  fastapiApps,
  events,
  remoteHosts,
  capabilities,
  wsState,
  fileInitialPath,
  filePrefs,
  settingsOpen,
  toast,
  hasPerm,
  onSelectTab,
  onOpenSettings,
  onCloseSettings,
  onUserUpdated,
  onLogout,
  onRefreshServices,
  onRefreshFastApi,
  onHostsChanged,
  onOpenVaultInFiles,
  onUpdateFilePrefs,
  onCurrentUserLanguageChanged,
  onNotify,
}: DefaultLayoutProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem('anodo:sidebar-collapsed') === '1';
    } catch {
      return false;
    }
  });

  function handleToggleCollapse() {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('anodo:sidebar-collapsed', next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }

  return (
    <div className="liquid-canvas min-h-dvh text-[#E8EEF7] flex overflow-x-clip">
      {/* Optical ambient light pools refracted through Liquid Glass surfaces */}
      <div className="liquid-orb-layer" aria-hidden="true">
        <div className="liquid-orb liquid-orb-teal" />
        <div className="liquid-orb liquid-orb-sky" />
        <div className="liquid-orb liquid-orb-indigo" />
      </div>

      <AppSidebar
        user={user}
        activeTab={activeTab}
        collapsed={sidebarCollapsed}
        mobileMenuOpen={mobileMenuOpen}
        hasPerm={hasPerm}
        onSelectTab={onSelectTab}
        onToggleCollapse={handleToggleCollapse}
        onCloseMobile={() => setMobileMenuOpen(false)}
        onOpenSettings={onOpenSettings}
        onLogout={onLogout}
      />

      <div
        className={`relative z-10 flex-1 min-w-0 flex flex-col transition-[padding-left] duration-200 ease-out ${
          sidebarCollapsed ? 'lg:pl-[76px]' : 'lg:pl-[256px]'
        }`}
      >
        <AppHeader
          activeTab={activeTab}
          telemetry={telemetry}
          wsState={wsState}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          onOpenSettings={onOpenSettings}
        />

        <AppContent
          activeTab={activeTab}
          token={token}
          user={user}
          telemetry={telemetry}
          batterySummary={batterySummary}
          services={services}
          fastapiApps={fastapiApps}
          events={events}
          remoteHosts={remoteHosts}
          capabilities={capabilities}
          fileInitialPath={fileInitialPath}
          filePrefs={filePrefs}
          hasPerm={hasPerm}
          onNavigate={onSelectTab}
          onRefreshServices={onRefreshServices}
          onRefreshFastApi={onRefreshFastApi}
          onHostsChanged={onHostsChanged}
          onOpenVaultInFiles={onOpenVaultInFiles}
          onUpdateFilePrefs={onUpdateFilePrefs}
          onCurrentUserLanguageChanged={onCurrentUserLanguageChanged}
          onNotify={onNotify}
        />
      </div>

      <AppMobileNav
        activeTab={activeTab}
        hasPerm={hasPerm}
        onSelectTab={onSelectTab}
        onOpenMore={() => setMobileMenuOpen(true)}
      />

      <UserSettingsModal
        open={settingsOpen}
        onClose={onCloseSettings}
        token={token}
        user={user}
        onUserUpdated={onUserUpdated}
        onNotify={onNotify}
      />

      <OfflineIndicator />
      <AppUpdateBanner />

      {toast && (
        <div
          role="status"
          className={`surface-elevated fixed bottom-20 lg:bottom-6 left-4 right-4 sm:left-auto sm:right-6 z-50 sm:max-w-sm px-4 py-3 rounded-xl text-xs font-medium transition-opacity ${
            toast.tone === 'error'
              ? 'border-[#EF4444]/45 text-[#FCA5A5]'
              : 'border-[#14B8A6]/45 text-[#CCFBF1]'
          }`}
        >
          {toast.message}
        </div>
      )}
    </div>
  );
}
