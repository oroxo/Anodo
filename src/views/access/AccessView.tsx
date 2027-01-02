import React, { useEffect, useState } from 'react';
import { Plus, Shield, Trash2, UserPlus, X } from 'lucide-react';
import type {
  AdminAccount,
  AppLanguage,
  OsUser,
  Permission,
  RoleDefinition,
} from '../../types/index.ts';
import { apiFetch } from '../../services/api.ts';
import { formatDateTime } from '../../utils/format.ts';
import { useI18n } from '../../i18n/I18nContext.tsx';
import { SUPPORTED_LANGUAGES } from '../../i18n/translations.ts';

interface AccessViewProps {
  token: string;
  currentUsername: string;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
  onCurrentUserLanguageChanged?: (lang: AppLanguage) => void;
}

const PERMISSION_IDS: Permission[] = [
  'metrics:read',
  'events:read',
  'services:control',
  'fastapi:manage',
  'files:read',
  'files:manage',
  'vault:manage',
  'power:manage',
  'openvpn:manage',
  'hosts:manage',
  'telegram:manage',
  'users:manage',
];

export function AccessView({
  token,
  currentUsername,
  onNotify,
  onCurrentUserLanguageChanged,
}: AccessViewProps) {
  const { dict, locale, lang, fmt } = useI18n();
  const [admins, setAdmins] = useState<AdminAccount[]>([]);
  const [roles, setRoles] = useState<RoleDefinition[]>([]);
  const [osUsers, setOsUsers] = useState<OsUser[]>([]);
  const [pamAvailable, setPamAvailable] = useState(false);
  const [loading, setLoading] = useState(true);

  const [showUserForm, setShowUserForm] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newDisplay, setNewDisplay] = useState('');
  const [newRoleId, setNewRoleId] = useState('operator');
  const [newAuthSource, setNewAuthSource] = useState<'local' | 'pam'>('local');
  const [newLanguage, setNewLanguage] = useState<AppLanguage>(lang);
  const [newPassword, setNewPassword] = useState('');

  const [showRoleForm, setShowRoleForm] = useState(false);
  const [roleName, setRoleName] = useState('');
  const [roleDesc, setRoleDesc] = useState('');
  const [rolePerms, setRolePerms] = useState<Permission[]>(['metrics:read', 'events:read']);

  const [busy, setBusy] = useState<string | null>(null);

  async function loadAll() {
    try {
      const res = await apiFetch<{
        admins: AdminAccount[];
        roles: RoleDefinition[];
        osUsers: OsUser[];
        pamAvailable: boolean;
      }>('/api/users', { token });
      setAdmins(res.admins);
      setRoles(res.roles);
      setOsUsers(res.osUsers);
      setPamAvailable(res.pamAvailable);
      if (res.pamAvailable) {
        setNewAuthSource('pam');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.access.errLoad, 'error');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadAll();
  }, [token]);

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault();
    setBusy('create-user');
    try {
      await apiFetch('/api/users', {
        method: 'POST',
        token,
        body: {
          username: newUsername,
          displayName: newDisplay || newUsername,
          roleId: newRoleId,
          authSource: newAuthSource,
          language: newLanguage,
          password: newAuthSource === 'local' ? newPassword : '',
        },
      });
      onNotify(fmt(dict.access.userCreated, { name: newUsername }), 'info');
      setNewUsername('');
      setNewDisplay('');
      setNewPassword('');
      setNewLanguage(lang);
      setShowUserForm(false);
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.access.errCreateUser, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleUpdateUserRole(username: string, roleId: string) {
    setBusy(`user:${username}`);
    try {
      await apiFetch(`/api/users/${encodeURIComponent(username)}`, {
        method: 'PUT',
        token,
        body: { roleId },
      });
      onNotify(fmt(dict.access.roleUpdated, { name: username }), 'info');
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.access.errUpdateRole, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleUpdateUserLanguage(username: string, nextLang: AppLanguage) {
    setBusy(`user:${username}`);
    try {
      await apiFetch(`/api/users/${encodeURIComponent(username)}`, {
        method: 'PUT',
        token,
        body: { language: nextLang },
      });
      if (username === currentUsername && onCurrentUserLanguageChanged) {
        onCurrentUserLanguageChanged(nextLang);
      }
      onNotify(fmt(dict.access.langUpdated, { name: username }), 'info');
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.access.errUpdateLang, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleToggleUser(admin: AdminAccount) {
    setBusy(`user:${admin.username}`);
    try {
      await apiFetch(`/api/users/${encodeURIComponent(admin.username)}`, {
        method: 'PUT',
        token,
        body: { enabled: !admin.enabled },
      });
      onNotify(
        fmt(
          !admin.enabled ? dict.access.userToggledEnabled : dict.access.userToggledDisabled,
          { name: admin.username }
        ),
        'info'
      );
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.access.errToggleUser, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleDeleteUser(username: string) {
    setBusy(`del:${username}`);
    try {
      await apiFetch(`/api/users/${encodeURIComponent(username)}`, {
        method: 'DELETE',
        token,
      });
      onNotify(fmt(dict.access.userRevoked, { name: username }), 'info');
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.access.errDeleteUser, 'error');
    } finally {
      setBusy(null);
    }
  }

  function toggleNewRolePerm(perm: Permission) {
    setRolePerms((prev) =>
      prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm]
    );
  }

  async function handleCreateRole(e: React.FormEvent) {
    e.preventDefault();
    setBusy('create-role');
    try {
      await apiFetch('/api/roles', {
        method: 'POST',
        token,
        body: {
          name: roleName,
          description: roleDesc,
          permissions: rolePerms,
        },
      });
      onNotify(fmt(dict.access.roleCreated, { name: roleName }), 'info');
      setRoleName('');
      setRoleDesc('');
      setRolePerms(['metrics:read', 'events:read']);
      setShowRoleForm(false);
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.access.errCreateRole, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleToggleRolePerm(role: RoleDefinition, perm: Permission) {
    if (role.id === 'superadmin') return;
    const has = role.permissions.includes(perm);
    const next = has ? role.permissions.filter((p) => p !== perm) : [...role.permissions, perm];
    if (next.length === 0) {
      onNotify(dict.access.minOnePerm, 'error');
      return;
    }
    setBusy(`role:${role.id}`);
    try {
      await apiFetch(`/api/roles/${role.id}`, {
        method: 'PUT',
        token,
        body: { permissions: next },
      });
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.access.errUpdatePerms, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleDeleteRole(role: RoleDefinition) {
    setBusy(`del-role:${role.id}`);
    try {
      await apiFetch(`/api/roles/${role.id}`, { method: 'DELETE', token });
      onNotify(fmt(dict.access.roleDeleted, { name: role.name }), 'info');
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.access.errDeleteRole, 'error');
    } finally {
      setBusy(null);
    }
  }

  if (loading) {
    return <div className="surface-card rounded-2xl h-80 animate-pulse" />;
  }

  const unassignedOsUsers = osUsers.filter(
    (u) => !admins.some((a) => a.username === u.username)
  );

  return (
    <div className="space-y-8">
      {/* Admin Users Section */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold text-white">{dict.access.usersTitle}</h2>
            <p className="text-sm text-[#8A96A8] mt-0.5">
              {fmt(dict.access.usersSubtitlePrefix, { count: osUsers.length })}{' '}
              <span className="font-mono">/etc/passwd</span> · {dict.access.pamSystem}{' '}
              {pamAvailable ? dict.common.available : dict.access.pamFallback}
            </p>
          </div>
          <button
            onClick={() => setShowUserForm((v) => !v)}
            className="flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] transition-colors whitespace-nowrap"
          >
            {showUserForm ? <X className="w-3.5 h-3.5" /> : <UserPlus className="w-3.5 h-3.5" />}
            {showUserForm ? dict.common.cancel : dict.access.assignUser}
          </button>
        </div>

        {showUserForm && (
          <form onSubmit={handleCreateUser} className="surface-card rounded-2xl p-6 space-y-4">
            <h3 className="text-sm font-semibold text-white">{dict.access.authorizeTitle}</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-6 gap-4">
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.access.osUserLabel}
                </label>
                <input
                  required
                  list="unassigned-os-users"
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                  placeholder={dict.access.osUserPlaceholder}
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
                <datalist id="unassigned-os-users">
                  {unassignedOsUsers.map((u) => (
                    <option key={u.username} value={u.username}>
                      UID {u.uid}
                    </option>
                  ))}
                </datalist>
              </div>
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.access.displayNameLabel}
                </label>
                <input
                  value={newDisplay}
                  onChange={(e) => setNewDisplay(e.target.value)}
                  placeholder={dict.access.displayNamePlaceholder}
                  className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
              </div>
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.access.roleLabel}
                </label>
                <select
                  value={newRoleId}
                  onChange={(e) => setNewRoleId(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                >
                  {roles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.access.languageLabel}
                </label>
                <select
                  value={newLanguage}
                  onChange={(e) => setNewLanguage(e.target.value === 'en' ? 'en' : 'es')}
                  className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                >
                  {SUPPORTED_LANGUAGES.map((opt) => (
                    <option key={opt.code} value={opt.code}>
                      {opt.nativeLabel}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.access.validationLabel}
                </label>
                <select
                  value={newAuthSource}
                  onChange={(e) => setNewAuthSource(e.target.value === 'pam' ? 'pam' : 'local')}
                  className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                >
                  <option value="local">{dict.access.authLocalOption}</option>
                  <option value="pam" disabled={!pamAvailable}>
                    {dict.access.authPamOption}
                    {!pamAvailable ? ` (${dict.common.notInstalled})` : ''}
                  </option>
                </select>
              </div>
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {newAuthSource === 'local'
                    ? dict.access.passwordLocalLabel
                    : dict.access.passwordPamLabel}
                </label>
                <input
                  type="password"
                  required={newAuthSource === 'local'}
                  disabled={newAuthSource === 'pam'}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white disabled:opacity-40 focus:outline-none focus:border-[#14B8A6]"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="submit"
                disabled={busy === 'create-user'}
                className="px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 transition-colors"
              >
                {busy === 'create-user' ? dict.common.saving : dict.access.saveAccess}
              </button>
            </div>
          </form>
        )}

        <div className="surface-card rounded-2xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-white/[0.08] text-xs text-[#8A96A8] bg-[#0D1117]/60">
                  <th className="text-left font-medium px-5 py-3">{dict.access.colOsUser}</th>
                  <th className="text-left font-medium px-4 py-3">{dict.access.colRole}</th>
                  <th className="text-left font-medium px-4 py-3">{dict.access.colLanguage}</th>
                  <th className="text-left font-medium px-4 py-3">{dict.access.colAuth}</th>
                  <th className="text-left font-medium px-4 py-3">{dict.access.colStatus}</th>
                  <th className="text-left font-medium px-4 py-3">{dict.access.colLastLogin}</th>
                  <th className="text-right font-medium px-5 py-3">{dict.access.colActions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {admins.map((admin) => {
                  const isSelf = admin.username === currentUsername;
                  return (
                    <tr key={admin.username} className="hover:bg-[#141A23]/70 transition-colors">
                      <td className="px-5 py-3">
                        <div className="font-mono text-xs text-white">
                          {admin.username}
                          {isSelf && (
                            <span className="ml-2 font-sans text-[#14B8A6]">{dict.access.you}</span>
                          )}
                        </div>
                        <div className="text-[11px] text-[#7C8BA1]">{admin.displayName}</div>
                      </td>
                      <td className="px-4 py-3">
                        <select
                          disabled={busy === `user:${admin.username}`}
                          value={admin.roleId}
                          onChange={(e) => void handleUpdateUserRole(admin.username, e.target.value)}
                          className="px-2.5 py-1.5 text-xs rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                        >
                          {roles.map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="px-4 py-3">
                        <select
                          disabled={busy === `user:${admin.username}`}
                          value={admin.language === 'en' ? 'en' : 'es'}
                          aria-label={`${admin.username} - ${dict.access.colLanguage}`}
                          onChange={(e) =>
                            void handleUpdateUserLanguage(
                              admin.username,
                              e.target.value === 'en' ? 'en' : 'es'
                            )
                          }
                          className="px-2.5 py-1.5 text-xs rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                        >
                          {SUPPORTED_LANGUAGES.map((opt) => (
                            <option key={opt.code} value={opt.code}>
                              {opt.nativeLabel}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="px-4 py-3 text-xs text-[#A5B4C7] whitespace-nowrap">
                        {admin.authSource === 'pam'
                          ? dict.access.pamOsLabel
                          : dict.access.localScryptLabel}
                      </td>
                      <td className="px-4 py-3">
                        <button
                          disabled={isSelf || busy === `user:${admin.username}`}
                          onClick={() => void handleToggleUser(admin)}
                          className={`text-xs font-medium disabled:opacity-60 ${
                            admin.enabled ? 'text-[#5EEAD4]' : 'text-[#F87171]'
                          }`}
                        >
                          {admin.enabled ? dict.access.active : dict.access.disabled}
                        </button>
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] tabular-nums text-[#8A96A8] whitespace-nowrap">
                        {formatDateTime(admin.lastLoginAt, locale)}
                      </td>
                      <td className="px-5 py-3 text-right">
                        {!isSelf && (
                          <button
                            disabled={busy === `del:${admin.username}`}
                            onClick={() => void handleDeleteUser(admin.username)}
                            title={dict.access.revokeAccess}
                            className="p-2 rounded-lg text-[#64748B] hover:text-[#F87171] hover:bg-[#EF4444]/10 transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {admins.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-5 py-8 text-center text-xs text-[#8A96A8]">
                      {dict.access.emptyAdmins}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Custom Roles Matrix Section */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold text-white">{dict.access.rolesTitle}</h2>
            <p className="text-sm text-[#8A96A8] mt-0.5">{dict.access.rolesSubtitle}</p>
          </div>
          <button
            onClick={() => setShowRoleForm((v) => !v)}
            className="flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-white hover:border-[#14B8A6] transition-colors whitespace-nowrap"
          >
            {showRoleForm ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
            {showRoleForm ? dict.common.cancel : dict.access.createRole}
          </button>
        </div>

        {showRoleForm && (
          <form onSubmit={handleCreateRole} className="surface-card rounded-2xl p-6 space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.access.roleNameLabel}
                </label>
                <input
                  required
                  value={roleName}
                  onChange={(e) => setRoleName(e.target.value)}
                  placeholder={dict.access.roleNamePlaceholder}
                  className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
              </div>
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.common.description}
                </label>
                <input
                  value={roleDesc}
                  onChange={(e) => setRoleDesc(e.target.value)}
                  placeholder={dict.access.roleDescPlaceholder}
                  className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5 text-xs text-[#CBD5E1]">
              {PERMISSION_IDS.map((permId) => (
                <label key={permId} className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={rolePerms.includes(permId)}
                    onChange={() => toggleNewRolePerm(permId)}
                    className="accent-[#14B8A6]"
                  />
                  {dict.permissions[permId]}
                </label>
              ))}
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busy === 'create-role'}
                className="px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 transition-colors"
              >
                {dict.access.saveRole}
              </button>
            </div>
          </form>
        )}

        <div className="surface-card rounded-2xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-white/[0.08] text-[#8A96A8] bg-[#0D1117]/60">
                  <th className="text-left font-medium px-5 py-3">{dict.access.colRoleName}</th>
                  {PERMISSION_IDS.map((permId) => (
                    <th key={permId} className="text-center font-medium px-3 py-3 whitespace-nowrap">
                      {dict.permissions[permId]}
                    </th>
                  ))}
                  <th className="text-right font-medium px-5 py-3">{dict.access.colAction}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {roles.map((role) => (
                  <tr key={role.id} className="hover:bg-[#141A23]/70 transition-colors">
                    <td className="px-5 py-3.5">
                      <div className="flex items-center gap-1.5 font-medium text-white">
                        <Shield className="w-3.5 h-3.5 text-[#14B8A6]" />
                        {role.name}
                      </div>
                      <div className="text-[11px] text-[#7C8BA1] mt-0.5 max-w-[220px]">
                        {role.description || dict.access.customRoleFallback}
                      </div>
                    </td>
                    {PERMISSION_IDS.map((permId) => (
                      <td key={permId} className="text-center px-3 py-3.5">
                        <input
                          type="checkbox"
                          aria-label={`${role.name} - ${dict.permissions[permId]}`}
                          disabled={role.id === 'superadmin' || busy === `role:${role.id}`}
                          checked={role.permissions.includes(permId)}
                          onChange={() => void handleToggleRolePerm(role, permId)}
                          className="accent-[#14B8A6] w-4 h-4 disabled:opacity-60"
                        />
                      </td>
                    ))}
                    <td className="px-5 py-3.5 text-right">
                      {role.isSystem ? (
                        <span className="text-[11px] text-[#64748B]">{dict.access.baseBadge}</span>
                      ) : (
                        <button
                          disabled={busy === `del-role:${role.id}`}
                          onClick={() => void handleDeleteRole(role)}
                          className="p-1.5 rounded-lg text-[#64748B] hover:text-[#F87171] hover:bg-[#EF4444]/10 transition-colors"
                          title={dict.access.deleteRole}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}
