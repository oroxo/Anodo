import { LogOut, PanelLeftClose, PanelLeftOpen, Server, Settings, X } from 'lucide-react';
import { NAV_GROUPS } from '../_nav.tsx';
import { useI18n } from '../i18n/I18nContext.tsx';
import type { TabId } from '../routes.ts';
import type { AuthSessionUser, Permission } from '../types/index.ts';
import { PWAInstallButton } from './PWAInstallButton.tsx';

interface AppSidebarProps {
  user: AuthSessionUser;
  activeTab: TabId;
  collapsed: boolean;
  mobileMenuOpen: boolean;
  hasPerm: (perm: Permission) => boolean;
  onSelectTab: (tab: TabId) => void;
  onToggleCollapse: () => void;
  onCloseMobile: () => void;
  onOpenSettings: () => void;
  onLogout: () => void;
}

export function AppSidebar({
  user,
  activeTab,
  collapsed,
  mobileMenuOpen,
  hasPerm,
  onSelectTab,
  onToggleCollapse,
  onCloseMobile,
  onOpenSettings,
  onLogout,
}: AppSidebarProps) {
  const { dict } = useI18n();
  const authSourceLabel =
    user.authSource === 'pam' ? 'PAM' : user.authSource === 'env' ? 'ENV' : 'Local';

  return (
    <>
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/60 backdrop-blur-sm lg:hidden"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
      )}

      <aside
        className={`glass-sidebar fixed lg:sticky top-0 left-0 z-40 h-dvh shrink-0 flex flex-col transition-[transform,width] duration-200 ease-out lg:translate-x-0 pb-[env(safe-area-inset-bottom)] ${
          collapsed ? 'lg:w-[76px] w-[256px]' : 'w-[256px]'
        } max-w-[84vw] ${mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'}`}
      >
        {/* Brand lockup */}
        <div
          className={`h-16 flex items-center border-b border-white/[0.08] shrink-0 ${
            collapsed ? 'lg:justify-center lg:px-0 px-5 justify-between' : 'px-5 justify-between'
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-[#14B8A6]/30 to-[#38BDF8]/15 border border-[#5EEAD4]/30 shadow-[inset_0_1px_0_rgba(255,255,255,0.2)] flex items-center justify-center text-[#5EEAD4] shrink-0">
              <Server className="w-4 h-4" />
            </div>
            <span
              className={`font-display font-semibold tracking-tight text-white text-lg whitespace-nowrap ${
                collapsed ? 'lg:hidden' : ''
              }`}
            >
              {dict.common.appName}
            </span>
          </div>
          <button
            type="button"
            className="lg:hidden p-1.5 rounded-lg text-[#94A3B8] hover:text-white hover:bg-white/[0.06] transition-colors"
            onClick={onCloseMobile}
            aria-label={dict.common.closeMenu}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Grouped Navigation Hierarchy */}
        <nav className="flex-1 px-3 py-4 space-y-5 overflow-y-auto">
          {NAV_GROUPS.map((group) => {
            const visibleItems = group.items.filter((item) => hasPerm(item.requiredPerm));
            if (visibleItems.length === 0) return null;
            return (
              <div key={group.key} className="space-y-1">
                <div
                  className={`px-3 pb-1 text-[11px] font-medium text-[#7C8BA1] tracking-[0.01em] whitespace-nowrap truncate ${
                    collapsed ? 'lg:hidden' : ''
                  }`}
                >
                  {dict.navGroups[group.key]}
                </div>
                {collapsed && (
                  <div
                    className="hidden lg:block mx-3 mb-2 border-t border-white/[0.07]"
                    aria-hidden="true"
                  />
                )}
                {visibleItems.map((item) => {
                  const Icon = item.icon;
                  const active = activeTab === item.id;
                  const label = dict.nav[item.id];
                  return (
                    <button
                      key={item.id}
                      type="button"
                      title={collapsed ? label : undefined}
                      onClick={() => {
                        onSelectTab(item.id);
                        onCloseMobile();
                      }}
                      className={`w-full flex items-center rounded-xl text-sm font-medium transition-all duration-150 whitespace-nowrap border ${
                        collapsed ? 'lg:justify-center lg:px-0 lg:py-2.5 px-3 py-2 gap-3' : 'px-3 py-2 gap-3'
                      } ${
                        active
                          ? 'glass-active-nav text-[#7EF4E4]'
                          : 'border-transparent text-[#94A3B8] hover:text-white hover:bg-white/[0.05]'
                      }`}
                    >
                      <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-[#5EEAD4]' : ''}`} />
                      <span className={`truncate ${collapsed ? 'lg:hidden' : ''}`}>{label}</span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </nav>

        {/* Bottom User Block & Collapse Toggle */}
        <div className="p-3 border-t border-white/[0.08] space-y-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              onCloseMobile();
              onOpenSettings();
            }}
            className={`w-full rounded-xl text-left hover:bg-white/[0.06] transition-colors flex items-center ${
              collapsed ? 'lg:justify-center lg:p-2 px-2.5 py-2 justify-between gap-2' : 'px-2.5 py-2 justify-between gap-2'
            }`}
            aria-label={dict.settings.openSettings}
            title={collapsed ? `${user.username} · ${user.roleName}` : undefined}
          >
            <div className={`min-w-0 ${collapsed ? 'lg:hidden' : ''}`}>
              <div className="text-xs font-medium text-white truncate font-mono">
                {user.username}
              </div>
              <div className="text-[11px] text-[#8A96A8] truncate mt-0.5">
                {user.roleName} · {authSourceLabel}
              </div>
            </div>
            <Settings className="w-4 h-4 text-[#8A96A8] shrink-0" />
          </button>

          <div className={collapsed ? 'lg:hidden' : ''}>
            <PWAInstallButton />
          </div>

          <div className={`flex items-center gap-1.5 ${collapsed ? 'lg:flex-col' : ''}`}>
            <button
              type="button"
              onClick={onLogout}
              title={collapsed ? dict.common.logout : undefined}
              className={`flex items-center rounded-lg text-xs font-medium text-[#94A3B8] hover:text-white hover:bg-white/[0.06] transition-colors whitespace-nowrap ${
                collapsed ? 'lg:justify-center lg:p-2 flex-1 gap-2 px-3 py-2' : 'flex-1 gap-2 px-3 py-2'
              }`}
            >
              <LogOut className="w-3.5 h-3.5 shrink-0" />
              <span className={collapsed ? 'lg:hidden' : ''}>{dict.common.logout}</span>
            </button>
            <button
              type="button"
              onClick={onToggleCollapse}
              title={collapsed ? dict.navGroups.expandSidebar : dict.navGroups.collapseSidebar}
              aria-label={
                collapsed ? dict.navGroups.expandSidebar : dict.navGroups.collapseSidebar
              }
              className="hidden lg:inline-flex items-center justify-center p-2 rounded-lg text-[#7C8BA1] hover:text-white hover:bg-white/[0.06] transition-colors shrink-0"
            >
              {collapsed ? (
                <PanelLeftOpen className="w-4 h-4" />
              ) : (
                <PanelLeftClose className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
