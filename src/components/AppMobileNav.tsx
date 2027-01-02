import { MoreHorizontal } from 'lucide-react';
import { NAV_ITEMS } from '../_nav.tsx';
import { useI18n } from '../i18n/I18nContext.tsx';
import { MOBILE_PRIMARY_TABS, type TabId } from '../routes.ts';
import type { Permission } from '../types/index.ts';

interface AppMobileNavProps {
  activeTab: TabId;
  hasPerm: (perm: Permission) => boolean;
  onSelectTab: (tab: TabId) => void;
  onOpenMore: () => void;
}

export function AppMobileNav({
  activeTab,
  hasPerm,
  onSelectTab,
  onOpenMore,
}: AppMobileNavProps) {
  const { dict } = useI18n();
  const primaryMobileNav = NAV_ITEMS.filter(
    (item) => hasPerm(item.requiredPerm) && MOBILE_PRIMARY_TABS.includes(item.id)
  );

  return (
    <nav
      aria-label={dict.common.mobileNavAria}
      className="glass-mobile-nav lg:hidden fixed bottom-0 inset-x-0 z-20 pb-[env(safe-area-inset-bottom)]"
    >
      <div className="flex items-stretch justify-around h-16 px-1">
        {primaryMobileNav.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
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
          type="button"
          onClick={onOpenMore}
          className={`flex-1 flex flex-col items-center justify-center gap-1 text-[10px] font-medium transition-colors ${
            !primaryMobileNav.some((n) => n.id === activeTab) ? 'text-[#5EEAD4]' : 'text-[#8A96A8]'
          }`}
        >
          <MoreHorizontal className="w-5 h-5 shrink-0" />
          <span>{dict.common.more}</span>
        </button>
      </div>
    </nav>
  );
}
