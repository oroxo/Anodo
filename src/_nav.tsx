import {
  Activity,
  Bell,
  Code2,
  FolderOpen,
  Lock,
  Monitor,
  ScrollText,
  Server,
  Shield,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import type { NavGroupKey, TabId } from './routes.ts';
import type { Permission } from './types/index.ts';

export interface NavItemConfig {
  id: TabId;
  icon: typeof Activity;
  requiredPerm: Permission;
}

export interface NavGroupConfig {
  key: NavGroupKey;
  items: NavItemConfig[];
}

export const NAV_GROUPS: NavGroupConfig[] = [
  {
    key: 'principal',
    items: [{ id: 'overview', icon: Activity, requiredPerm: 'metrics:read' }],
  },
  {
    key: 'operations',
    items: [
      { id: 'services', icon: Server, requiredPerm: 'metrics:read' },
      { id: 'fastapi', icon: Code2, requiredPerm: 'metrics:read' },
      { id: 'hosts', icon: Monitor, requiredPerm: 'metrics:read' },
    ],
  },
  {
    key: 'dataSecurity',
    items: [
      { id: 'files', icon: FolderOpen, requiredPerm: 'files:read' },
      { id: 'vaults', icon: Lock, requiredPerm: 'metrics:read' },
      { id: 'openvpn', icon: Shield, requiredPerm: 'metrics:read' },
    ],
  },
  {
    key: 'system',
    items: [
      { id: 'power', icon: Zap, requiredPerm: 'metrics:read' },
      { id: 'telegram', icon: Bell, requiredPerm: 'metrics:read' },
      { id: 'events', icon: ScrollText, requiredPerm: 'events:read' },
      { id: 'access', icon: ShieldCheck, requiredPerm: 'users:manage' },
    ],
  },
];

export const NAV_ITEMS: NavItemConfig[] = NAV_GROUPS.flatMap((group) => group.items);
