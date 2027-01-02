import type { Permission } from './types/index.ts';

export type TabId =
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

export type NavGroupKey = 'principal' | 'operations' | 'dataSecurity' | 'system';

export interface RouteEntry {
  id: TabId;
  group: NavGroupKey;
  requiredPerm: Permission;
}

export const ROUTES: RouteEntry[] = [
  { id: 'overview', group: 'principal', requiredPerm: 'metrics:read' },
  { id: 'services', group: 'operations', requiredPerm: 'metrics:read' },
  { id: 'fastapi', group: 'operations', requiredPerm: 'metrics:read' },
  { id: 'hosts', group: 'operations', requiredPerm: 'metrics:read' },
  { id: 'files', group: 'dataSecurity', requiredPerm: 'files:read' },
  { id: 'vaults', group: 'dataSecurity', requiredPerm: 'metrics:read' },
  { id: 'openvpn', group: 'dataSecurity', requiredPerm: 'metrics:read' },
  { id: 'power', group: 'system', requiredPerm: 'metrics:read' },
  { id: 'telegram', group: 'system', requiredPerm: 'metrics:read' },
  { id: 'events', group: 'system', requiredPerm: 'events:read' },
  { id: 'access', group: 'system', requiredPerm: 'users:manage' },
];

export const ROUTE_MAP: Record<TabId, RouteEntry> = ROUTES.reduce(
  (acc, entry) => {
    acc[entry.id] = entry;
    return acc;
  },
  {} as Record<TabId, RouteEntry>
);

export const MOBILE_PRIMARY_TABS: TabId[] = ['overview', 'services', 'fastapi', 'files'];
