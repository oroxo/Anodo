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
import { AccessView } from '../views/access/AccessView.tsx';
import { OverviewView } from '../views/dashboard/OverviewView.tsx';
import { EventsView } from '../views/events/EventsView.tsx';
import { FastApiView } from '../views/fastapi/FastApiView.tsx';
import { FilesView } from '../views/files/FilesView.tsx';
import { HostsView } from '../views/hosts/HostsView.tsx';
import { OpenVpnView } from '../views/openvpn/OpenVpnView.tsx';
import { PowerView } from '../views/power/PowerView.tsx';
import { ServicesView } from '../views/services/ServicesView.tsx';
import { TelegramView } from '../views/telegram/TelegramView.tsx';
import { VaultsView } from '../views/vaults/VaultsView.tsx';

interface AppContentProps {
  activeTab: TabId;
  token: string;
  user: AuthSessionUser;
  telemetry: TelemetrySnapshot | null;
  batterySummary: BatterySummary | null;
  services: ServiceRecord[];
  fastapiApps: FastApiInstance[];
  events: ServerEvent[];
  remoteHosts: RemoteHost[] | null;
  capabilities: SystemCapabilities | null;
  fileInitialPath: string;
  filePrefs: UserFilePrefs;
  hasPerm: (perm: Permission) => boolean;
  onNavigate: (tab: TabId) => void;
  onRefreshServices: () => void;
  onRefreshFastApi: () => void;
  onHostsChanged: (hosts: RemoteHost[]) => void;
  onOpenVaultInFiles: (relPath: string) => void;
  onUpdateFilePrefs: (next: Partial<UserFilePrefs>) => Promise<void>;
  onCurrentUserLanguageChanged: (nextLang: 'es' | 'en') => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

export function AppContent({
  activeTab,
  token,
  user,
  telemetry,
  batterySummary,
  services,
  fastapiApps,
  events,
  remoteHosts,
  capabilities,
  fileInitialPath,
  filePrefs,
  hasPerm,
  onNavigate,
  onRefreshServices,
  onRefreshFastApi,
  onHostsChanged,
  onOpenVaultInFiles,
  onUpdateFilePrefs,
  onCurrentUserLanguageChanged,
  onNotify,
}: AppContentProps) {
  return (
    <main className="flex-1 p-4 sm:p-6 lg:p-8 pb-24 lg:pb-10 max-w-[1480px] w-full mx-auto">
      {activeTab === 'overview' && (
        <OverviewView
          telemetry={telemetry}
          batterySummary={batterySummary}
          services={services}
          fastapiApps={fastapiApps}
          events={events}
          onNavigate={onNavigate}
        />
      )}
      {activeTab === 'services' && (
        <ServicesView
          token={token}
          services={services}
          systemctlAvailable={Boolean(capabilities?.systemctlAvailable)}
          canControl={hasPerm('services:control')}
          onRefresh={onRefreshServices}
          onNotify={onNotify}
        />
      )}
      {activeTab === 'fastapi' && (
        <FastApiView
          token={token}
          apps={fastapiApps}
          capabilities={capabilities}
          canManage={hasPerm('fastapi:manage')}
          onRefresh={onRefreshFastApi}
          onNotify={onNotify}
        />
      )}
      {activeTab === 'files' && hasPerm('files:read') && (
        <FilesView
          token={token}
          initialPath={fileInitialPath}
          canManage={hasPerm('files:manage')}
          canManageVaults={hasPerm('vault:manage')}
          filePrefs={filePrefs}
          onUpdateFilePrefs={onUpdateFilePrefs}
          onNotify={onNotify}
        />
      )}
      {activeTab === 'vaults' && (
        <VaultsView
          token={token}
          canManage={hasPerm('vault:manage')}
          canManageFiles={hasPerm('files:manage')}
          filePrefs={filePrefs}
          onUpdateFilePrefs={onUpdateFilePrefs}
          onOpenInFiles={onOpenVaultInFiles}
          onNotify={onNotify}
        />
      )}
      {activeTab === 'power' && (
        <PowerView token={token} canManage={hasPerm('power:manage')} onNotify={onNotify} />
      )}
      {activeTab === 'openvpn' && (
        <OpenVpnView token={token} canManage={hasPerm('openvpn:manage')} onNotify={onNotify} />
      )}
      {activeTab === 'hosts' && (
        <HostsView
          token={token}
          canManage={hasPerm('hosts:manage')}
          serverTelemetry={telemetry}
          liveHosts={remoteHosts}
          onHostsChanged={onHostsChanged}
          onNotify={onNotify}
        />
      )}
      {activeTab === 'telegram' && (
        <TelegramView token={token} canManage={hasPerm('telegram:manage')} onNotify={onNotify} />
      )}
      {activeTab === 'events' && <EventsView events={events} />}
      {activeTab === 'access' && hasPerm('users:manage') && (
        <AccessView
          token={token}
          currentUsername={user.username}
          onCurrentUserLanguageChanged={onCurrentUserLanguageChanged}
          onNotify={onNotify}
        />
      )}
    </main>
  );
}
