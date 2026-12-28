import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  Code2,
  FolderOpen,
  Lock,
  LogOut,
  Menu,
  Monitor,
  MoreHorizontal,
  ScrollText,
  Server,
  Settings,
  Shield,
  ShieldCheck,
  X,
  Zap,
} from 'lucide-react';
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
} from './shared/types.ts';
import { apiFetch } from './lib/api.ts';
import { DEFAULT_FILE_PREFS } from './lib/fileSort.ts';
import { useI18n } from './i18n/I18nContext.tsx';
import { AuthGate } from './components/AuthGate.tsx';
import { OverviewView } from './components/OverviewView.tsx';
import { ServicesView } from './components/ServicesView.tsx';
import { FastApiView } from './components/FastApiView.tsx';
import { FilesView } from './components/FilesView.tsx';
import { VaultsView } from './components/VaultsView.tsx';
import { PowerView } from './components/PowerView.tsx';
import { OpenVpnView } from './components/OpenVpnView.tsx';
import { HostsView } from './components/HostsView.tsx';
import { TelegramView } from './components/TelegramView.tsx';
import { EventsView } from './components/EventsView.tsx';
import { AccessView } from './components/AccessView.tsx';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton.tsx';
import { AppUpdateBanner } from './components/AppUpdateBanner.tsx';
import { UserSettingsModal } from './components/UserSettingsModal.tsx';

type TabId =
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
  | 'access';

const NAV_ITEMS: {
  id: TabId;
  icon: typeof Activity;
  requiredPerm: Permission;
}[] = [
  { id: 'overview', icon: Activity, requiredPerm: 'metrics:read' },
  { id: 'services', icon: Server, requiredPerm: 'metrics:read' },
  { id: 'fastapi', icon: Code2, requiredPerm: 'metrics:read' },
  { id: 'files', icon: FolderOpen, requiredPerm: 'files:read' },
  { id: 'vaults', icon: Lock, requiredPerm: 'metrics:read' },
  { id: 'power', icon: Zap, requiredPerm: 'metrics:read' },
  { id: 'openvpn', icon: Shield, requiredPerm: 'metrics:read' },
  { id: 'hosts', icon: Monitor, requiredPerm: 'metrics:read' },
  { id: 'telegram', icon: Bell, requiredPerm: 'metrics:read' },
  { id: 'events', icon: ScrollText, requiredPerm: 'events:read' },
  { id: 'access', icon: ShieldCheck, requiredPerm: 'users:manage' },
];

export default function App() {
  const { dict, setLang, fmt } = useI18n();
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<AuthSessionUser | null>(null);
  const [activeTab, setActiveTab] = useState<TabId>('overview');
  const [fileInitialPath, setFileInitialPath] = useState('');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [telemetry, setTelemetry] = useState<TelemetrySnapshot | null>(null);
  const [batterySummary, setBatterySummary] = useState<BatterySummary | null>(null);
  const [services, setServices] = useState<ServiceRecord[]>([]);
  const [fastapiApps, setFastApiApps] = useState<FastApiInstance[]>([]);
  const [events, setEvents] = useState<ServerEvent[]>([]);
  const [remoteHosts, setRemoteHosts] = useState<RemoteHost[] | null>(null);
  const [capabilities, setCapabilities] = useState<SystemCapabilities | null>(null);
  const [wsState, setWsState] = useState<'connecting' | 'connected' | 'reconnecting'>('connecting');

  const [toast, setToast] = useState<{ message: string; tone: 'info' | 'error' } | null>(null);
  const toastTimer = useRef<number | null>(null);

  const notify = useCallback((message: string, tone: 'info' | 'error' = 'info') => {
    setToast({ message, tone });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 4500);
  }, []);

  const hasPerm = useCallback(
    (perm: Permission) => Boolean(user?.permissions.includes(perm)),
    [user]
  );

  const refreshServices = useCallback(async () => {
    if (!token) return;
    try {
      const res = await apiFetch<{ services: ServiceRecord[] }>('/api/services', { token });
      setServices(res.services);
    } catch {
      // ignore
    }
  }, [token]);

  const refreshFastApi = useCallback(async () => {
    if (!token) return;
    try {
      const res = await apiFetch<{ apps: FastApiInstance[] }>('/api/fastapi', { token });
      setFastApiApps(res.apps);
    } catch {
      // ignore
    }
  }, [token]);

  const refreshBattery = useCallback(async () => {
    if (!token) return;
    try {
      const res = await apiFetch<BatterySummary>('/api/battery', { token });
      setBatterySummary(res);
    } catch {
      // ignore
    }
  }, [token]);

  const loadInitialData = useCallback(
    async (authToken: string) => {
      try {
        const [tel, bat, svcs, apps, evts, caps] = await Promise.all([
          apiFetch<TelemetrySnapshot>('/api/telemetry', { token: authToken }),
          apiFetch<BatterySummary>('/api/battery', { token: authToken }).catch(() => null),
          apiFetch<{ services: ServiceRecord[] }>('/api/services', { token: authToken }),
          apiFetch<{ apps: FastApiInstance[] }>('/api/fastapi', { token: authToken }),
          apiFetch<{ events: ServerEvent[] }>('/api/events', { token: authToken }).catch(() => ({
            events: [] as ServerEvent[],
          })),
          apiFetch<SystemCapabilities>('/api/capabilities', { token: authToken }),
        ]);
        setTelemetry(tel);
        if (bat) setBatterySummary(bat);
        setServices(svcs.services);
        setFastApiApps(apps.apps);
        setEvents(evts.events);
        setCapabilities(caps);
      } catch (err) {
        notify(err instanceof Error ? err.message : dict.common.syncError, 'error');
      }
    },
    [notify, dict.common.syncError]
  );

  const userRef = useRef<AuthSessionUser | null>(user);
  const loadInitialDataRef = useRef(loadInitialData);
  const refreshBatteryRef = useRef(refreshBattery);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    loadInitialDataRef.current = loadInitialData;
  }, [loadInitialData]);

  useEffect(() => {
    refreshBatteryRef.current = refreshBattery;
  }, [refreshBattery]);

  useEffect(() => {
    if (!token) return;
    void loadInitialDataRef.current(token);

    let disposed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let retryDelayMs = 2000;

    const clearTimers = () => {
      if (reconnectTimer) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (pingTimer) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
    };

    const connect = () => {
      if (disposed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws`;
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        retryDelayMs = 2000;
        ws?.send(JSON.stringify({ type: 'auth', token }));
        setWsState('connected');
        if (pingTimer) window.clearInterval(pingTimer);
        pingTimer = window.setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send('{"type":"ping"}');
          }
        }, 25000);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as { type: string; payload?: unknown };
          if (msg.type === 'pong') return;
          const activeUser = userRef.current;
          const canReadEvents = Boolean(activeUser?.permissions.includes('events:read'));
          if (msg.type === 'init') {
            const p = msg.payload as {
              telemetry: TelemetrySnapshot;
              services: ServiceRecord[];
              fastapiApps: FastApiInstance[];
              events: ServerEvent[];
            };
            setTelemetry(p.telemetry);
            setServices(p.services);
            setFastApiApps(p.fastapiApps);
            if (Array.isArray(p.events) && canReadEvents) {
              setEvents(p.events);
            }
          } else if (msg.type === 'telemetry:tick') {
            setTelemetry(msg.payload as TelemetrySnapshot);
          } else if (msg.type === 'services:update') {
            setServices(msg.payload as ServiceRecord[]);
          } else if (msg.type === 'fastapi:update') {
            setFastApiApps(msg.payload as FastApiInstance[]);
          } else if (msg.type === 'hosts:update') {
            setRemoteHosts(msg.payload as RemoteHost[]);
          } else if (msg.type === 'event:new' && canReadEvents) {
            const incoming = msg.payload as ServerEvent;
            setEvents((prev) => {
              if (prev.some((e) => e.id === incoming.id)) return prev;
              return [incoming, ...prev].slice(0, 500);
            });
            if (incoming.category === 'energia') {
              void refreshBatteryRef.current();
            }
          }
        } catch {
          // ignore invalid frame
        }
      };

      ws.onclose = (ev) => {
        if (pingTimer) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (disposed) return;
        if (ev.code === 4001) {
          setToken(null);
          setUser(null);
          return;
        }
        setWsState('reconnecting');
        const delay = retryDelayMs;
        retryDelayMs = Math.min(retryDelayMs * 2, 15000);
        reconnectTimer = window.setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      disposed = true;
      clearTimers();
      ws?.close();
    };
  }, [token]);

  function handleAuthenticated(newToken: string, sessionUser: AuthSessionUser) {
    setToken(newToken);
    setUser(sessionUser);
    if (sessionUser.language === 'es' || sessionUser.language === 'en') {
      setLang(sessionUser.language);
    }
    setActiveTab('overview');
  }

  function handleLogout() {
    setToken(null);
    setUser(null);
    setSettingsOpen(false);
    setTelemetry(null);
    setBatterySummary(null);
    setServices([]);
    setFastApiApps([]);
    setRemoteHosts(null);
    setEvents([]);
  }

  function handleOpenVaultInFiles(relPath: string) {
    setFileInitialPath(relPath);
    setActiveTab('files');
  }

  const handleUpdateFilePrefs = useCallback(
    async (next: Partial<UserFilePrefs>) => {
      if (!token || !userRef.current) return;
      const previous = userRef.current;
      const optimistic: AuthSessionUser = { ...previous, ...next };
      setUser(optimistic);
      try {
        const res = await apiFetch<{ user: AuthSessionUser }>('/api/auth/preferences', {
          method: 'PUT',
          token,
          body: next,
        });
        if (res.user) {
          setUser(res.user);
        }
      } catch (err) {
        setUser(previous);
        notify(err instanceof Error ? err.message : dict.common.syncError, 'error');
      }
    },
    [token, notify, dict.common.syncError]
  );

  const filePrefs: UserFilePrefs = {
    fileSortBy: user?.fileSortBy || DEFAULT_FILE_PREFS.fileSortBy,
    fileSortDir: user?.fileSortDir || DEFAULT_FILE_PREFS.fileSortDir,
    showHiddenFiles:
      typeof user?.showHiddenFiles === 'boolean'
        ? user.showHiddenFiles
        : DEFAULT_FILE_PREFS.showHiddenFiles,
  };

  if (!token || !user) {
    return (
      <>
        <AuthGate onAuthenticated={handleAuthenticated} />
        <AppUpdateBanner />
      </>
    );
  }

  const visibleNav = NAV_ITEMS.filter((item) => hasPerm(item.requiredPerm));
  const currentTabLabel = dict.nav[activeTab] || dict.nav.overview;

  const primaryMobileNav = visibleNav.filter((item) =>
    ['overview', 'services', 'fastapi', 'files'].includes(item.id)
  );

  const authSourceLabel =
    user.authSource === 'pam' ? 'PAM' : user.authSource === 'env' ? 'ENV' : 'Local';

  return (
    <div className="min-h-dvh bg-[#0A0D12] text-[#E6ECF5] flex overflow-x-clip">
      {/* Mobile Sidebar Backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/60 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={`fixed lg:sticky top-0 left-0 z-40 h-dvh w-[248px] max-w-[82vw] shrink-0 bg-[#0D1117] border-r border-slate-800/80 flex flex-col transition-transform duration-200 lg:translate-x-0 pb-[env(safe-area-inset-bottom)] ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-16 px-6 flex items-center justify-between border-b border-slate-800/70">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-[#14B8A6]/15 border border-[#14B8A6]/30 flex items-center justify-center text-[#14B8A6]">
              <Server className="w-3.5 h-3.5" />
            </div>
            <span className="font-display font-semibold tracking-tight text-white text-lg">
              {dict.common.appName}
            </span>
          </div>
          <button
            className="lg:hidden p-1 text-[#8A96A8] hover:text-white"
            onClick={() => setMobileMenuOpen(false)}
            aria-label={dict.common.closeMenu}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 px-3 py-5 space-y-1 overflow-y-auto">
          {visibleNav.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => {
                  if (item.id === 'files' && activeTab !== 'files') {
                    setFileInitialPath('');
                  }
                  setActiveTab(item.id);
                  setMobileMenuOpen(false);
                }}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-[#14B8A6]/12 text-[#5EEAD4]'
                    : 'text-[#94A3B8] hover:text-white hover:bg-slate-800/45'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{dict.nav[item.id]}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-800/70 space-y-2.5">
          <button
            type="button"
            onClick={() => {
              setMobileMenuOpen(false);
              setSettingsOpen(true);
            }}
            className="w-full px-2.5 py-2 rounded-lg text-left hover:bg-slate-800/50 transition-colors flex items-center justify-between gap-2"
            aria-label={dict.settings.openSettings}
          >
            <div className="min-w-0">
              <div className="text-xs font-medium text-white truncate font-mono">
                {user.username}
              </div>
              <div className="text-[11px] text-[#8A96A8] truncate mt-0.5">
                {user.roleName} · {authSourceLabel}
              </div>
            </div>
            <Settings className="w-3.5 h-3.5 text-[#7C8BA1] shrink-0" />
          </button>
          <PWAInstallButton />
          <button
            onClick={handleLogout}
            className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium text-[#94A3B8] hover:text-white hover:bg-slate-800/60 transition-colors whitespace-nowrap"
          >
            <LogOut className="w-3.5 h-3.5" />
            {dict.common.logout}
          </button>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-20 min-h-16 pt-[env(safe-area-inset-top)] px-4 sm:px-5 lg:px-8 bg-[#0A0D12]/92 backdrop-blur border-b border-slate-800/80 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              className="lg:hidden p-2 -ml-1 rounded-lg text-[#94A3B8] hover:text-white hover:bg-slate-800/60"
              onClick={() => setMobileMenuOpen(true)}
              aria-label={dict.common.openMenu}
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm truncate">
              <span className="text-[#7C8BA1] hidden sm:inline">{dict.common.server}</span>
              <span className="text-slate-600 hidden sm:inline" aria-hidden="true">/</span>
              <span className="font-semibold text-white whitespace-nowrap">{currentTabLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3.5 text-xs shrink-0">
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
              onClick={() => setSettingsOpen(true)}
              title={dict.settings.openSettings}
              aria-label={dict.settings.openSettings}
              className="p-2 rounded-lg text-[#94A3B8] hover:text-white hover:bg-slate-800/60 transition-colors"
            >
              <Settings className="w-4 h-4" />
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-5 lg:p-8 pb-24 lg:pb-8 max-w-[1440px] w-full mx-auto">
          {activeTab === 'overview' && (
            <OverviewView
              telemetry={telemetry}
              batterySummary={batterySummary}
              services={services}
              fastapiApps={fastapiApps}
              events={events}
              onNavigate={setActiveTab}
            />
          )}
          {activeTab === 'services' && (
            <ServicesView
              token={token}
              services={services}
              systemctlAvailable={Boolean(capabilities?.systemctlAvailable)}
              canControl={hasPerm('services:control')}
              onRefresh={() => void refreshServices()}
              onNotify={notify}
            />
          )}
          {activeTab === 'fastapi' && (
            <FastApiView
              token={token}
              apps={fastapiApps}
              capabilities={capabilities}
              canManage={hasPerm('fastapi:manage')}
              onRefresh={() => void refreshFastApi()}
              onNotify={notify}
            />
          )}
          {activeTab === 'files' && hasPerm('files:read') && (
            <FilesView
              token={token}
              initialPath={fileInitialPath}
              canManage={hasPerm('files:manage')}
              canManageVaults={hasPerm('vault:manage')}
              filePrefs={filePrefs}
              onUpdateFilePrefs={handleUpdateFilePrefs}
              onNotify={notify}
            />
          )}
          {activeTab === 'vaults' && (
            <VaultsView
              token={token}
              canManage={hasPerm('vault:manage')}
              canManageFiles={hasPerm('files:manage')}
              filePrefs={filePrefs}
              onUpdateFilePrefs={handleUpdateFilePrefs}
              onOpenInFiles={handleOpenVaultInFiles}
              onNotify={notify}
            />
          )}
          {activeTab === 'power' && (
            <PowerView
              token={token}
              canManage={hasPerm('power:manage')}
              onNotify={notify}
            />
          )}
          {activeTab === 'openvpn' && (
            <OpenVpnView
              token={token}
              canManage={hasPerm('openvpn:manage')}
              onNotify={notify}
            />
          )}
          {activeTab === 'hosts' && (
            <HostsView
              token={token}
              canManage={hasPerm('hosts:manage')}
              serverTelemetry={telemetry}
              liveHosts={remoteHosts}
              onHostsChanged={setRemoteHosts}
              onNotify={notify}
            />
          )}
          {activeTab === 'telegram' && (
            <TelegramView
              token={token}
              canManage={hasPerm('telegram:manage')}
              onNotify={notify}
            />
          )}
          {activeTab === 'events' && <EventsView events={events} />}
          {activeTab === 'access' && hasPerm('users:manage') && (
            <AccessView
              token={token}
              currentUsername={user.username}
              onCurrentUserLanguageChanged={(nextLang) => {
                setLang(nextLang);
                setUser((prev) => (prev ? { ...prev, language: nextLang } : prev));
              }}
              onNotify={notify}
            />
          )}
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <nav
        aria-label={dict.common.mobileNavAria}
        className="lg:hidden fixed bottom-0 inset-x-0 z-20 bg-[#0D1117]/95 backdrop-blur border-t border-slate-800/80 pb-[env(safe-area-inset-bottom)]"
      >
        <div className="flex items-stretch justify-around h-16 px-1">
          {primaryMobileNav.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => {
                  if (item.id === 'files' && activeTab !== 'files') {
                    setFileInitialPath('');
                  }
                  setActiveTab(item.id);
                }}
                className={`flex-1 flex flex-col items-center justify-center gap-1 text-[10px] font-medium transition-colors min-w-0 ${
                  active ? 'text-[#5EEAD4]' : 'text-[#8A96A8]'
                }`}
              >
                <Icon className="w-5 h-5 shrink-0" />
                <span className="truncate max-w-full px-1">{dict.nav[item.id]}</span>
              </button>
            );
          })}
          <button
            onClick={() => setMobileMenuOpen(true)}
            className={`flex-1 flex flex-col items-center justify-center gap-1 text-[10px] font-medium transition-colors ${
              !primaryMobileNav.some((n) => n.id === activeTab) ? 'text-[#5EEAD4]' : 'text-[#8A96A8]'
            }`}
          >
            <MoreHorizontal className="w-5 h-5 shrink-0" />
            <span>{dict.common.more}</span>
          </button>
        </div>
      </nav>

      <UserSettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        token={token}
        user={user}
        onUserUpdated={(updated) => setUser(updated)}
        onNotify={notify}
      />

      <OfflineIndicator />
      <AppUpdateBanner />

      {/* Inline Toast */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-20 lg:bottom-5 left-4 right-4 sm:left-auto sm:right-5 z-50 sm:max-w-sm px-4 py-3 rounded-xl text-xs font-medium border shadow-xl transition-opacity ${
            toast.tone === 'error'
              ? 'bg-[#1F1215] border-[#EF4444]/40 text-[#FCA5A5]'
              : 'bg-[#101C1B] border-[#14B8A6]/40 text-[#CCFBF1]'
          }`}
        >
          {toast.message}
        </div>
      )}
    </div>
  );
}
