import { useCallback, useEffect, useRef, useState } from 'react';
import { AppUpdateBanner } from './components/AppUpdateBanner.tsx';
import { useI18n } from './i18n/I18nContext.tsx';
import { DefaultLayout } from './layout/DefaultLayout.tsx';
import type { TabId } from './routes.ts';
import { apiFetch } from './services/api.ts';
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
} from './types/index.ts';
import { DEFAULT_FILE_PREFS } from './utils/fileSort.ts';
import { AuthGate } from './views/auth/AuthGate.tsx';

export default function App() {
  const { dict, setLang } = useI18n();
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<AuthSessionUser | null>(null);
  const [activeTab, setActiveTab] = useState<TabId>('overview');
  const [fileInitialPath, setFileInitialPath] = useState('');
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

  function handleSelectTab(tab: TabId) {
    if (tab === 'files' && activeTab !== 'files') {
      setFileInitialPath('');
    }
    setActiveTab(tab);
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

  return (
    <DefaultLayout
      token={token}
      user={user}
      activeTab={activeTab}
      telemetry={telemetry}
      batterySummary={batterySummary}
      services={services}
      fastapiApps={fastapiApps}
      events={events}
      remoteHosts={remoteHosts}
      capabilities={capabilities}
      wsState={wsState}
      fileInitialPath={fileInitialPath}
      filePrefs={filePrefs}
      settingsOpen={settingsOpen}
      toast={toast}
      hasPerm={hasPerm}
      onSelectTab={handleSelectTab}
      onOpenSettings={() => setSettingsOpen(true)}
      onCloseSettings={() => setSettingsOpen(false)}
      onUserUpdated={setUser}
      onLogout={handleLogout}
      onRefreshServices={() => void refreshServices()}
      onRefreshFastApi={() => void refreshFastApi()}
      onHostsChanged={setRemoteHosts}
      onOpenVaultInFiles={handleOpenVaultInFiles}
      onUpdateFilePrefs={handleUpdateFilePrefs}
      onCurrentUserLanguageChanged={(nextLang) => {
        setLang(nextLang);
        setUser((prev) => (prev ? { ...prev, language: nextLang } : prev));
      }}
      onNotify={notify}
    />
  );
}
