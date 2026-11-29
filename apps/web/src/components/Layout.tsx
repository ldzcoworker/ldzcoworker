import { useEffect } from 'react';
import { Outlet, NavLink, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  LayoutDashboard,
  Users,
  CheckSquare,
  Building2,
  Settings,
  ShieldCheck,
  Wrench,
  LogOut,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { api } from '../lib/api';
import { useRealtime } from '../hooks/useRealtime';

const navItems = [
  { to: '/', icon: LayoutDashboard, label: 'Dashboard' },
  { to: '/tasks', icon: CheckSquare, label: 'Tasks' },
  { to: '/employees', icon: Users, label: 'Employees' },
  { to: '/approvals', icon: ShieldCheck, label: 'Approvals' },
  { to: '/tools', icon: Wrench, label: 'Tools' },
  { to: '/organization', icon: Building2, label: 'Organization' },
];

export function Layout() {
  const { user, organizations, currentOrganization, switchOrganization, logout } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { status, subscribe } = useRealtime();
  const orgId = currentOrganization?.id;

  const { data: pending } = useQuery({
    queryKey: ['approvals', orgId, 'pending-count'],
    enabled: Boolean(orgId),
    queryFn: async () => {
      const res = await api.get<{ pending: number }>(`/organizations/${orgId}/approvals/pending-count`);
      return res.data.pending;
    },
    refetchInterval: 30_000,
  });

  // Live badge + task cache invalidation.
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === 'approval.required') {
          queryClient.invalidateQueries({ queryKey: ['approvals', orgId] });
        }
        if (event.taskId && (event.type === 'task.completed' || event.type === 'task.failed')) {
          queryClient.invalidateQueries({ queryKey: ['task', orgId, event.taskId] });
        }
      }),
    [subscribe, queryClient, orgId]
  );

  const onSwitchOrg = async (id: string) => {
    if (id === orgId) return;
    await switchOrganization(id);
    queryClient.clear();
    navigate('/');
  };

  const onLogout = async () => {
    await logout();
    navigate('/login', { replace: true });
  };

  return (
    <div className="flex h-screen bg-gray-50">
      <aside className="hidden w-64 flex-col border-r border-gray-200 bg-white lg:flex">
        <div className="flex h-16 items-center gap-3 border-b border-gray-200 px-6">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary-600 font-bold text-white">
            AI
          </div>
          <span className="text-lg font-semibold text-gray-900">AI Coworker</span>
        </div>

        <nav className="flex-1 space-y-1 px-3 py-4">
          {navItems.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/'}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-primary-50 text-primary-700'
                    : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900'
                }`
              }
            >
              <item.icon className="h-5 w-5" />
              <span className="flex-1">{item.label}</span>
              {item.to === '/approvals' && pending ? (
                <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-700">
                  {pending}
                </span>
              ) : null}
            </NavLink>
          ))}
        </nav>

        <div className="border-t border-gray-200 p-3">
          <NavLink
            to="/settings"
            className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-100 hover:text-gray-900"
          >
            <Settings className="h-5 w-5" />
            Settings
          </NavLink>
        </div>
      </aside>

      <div className="flex flex-1 flex-col overflow-hidden">
        <header className="flex h-16 items-center justify-between border-b border-gray-200 bg-white px-6">
          <div className="flex items-center gap-3">
            {organizations.length > 0 && (
              <select
                aria-label="Organization"
                className="input w-auto py-1.5 text-sm"
                value={orgId ?? ''}
                onChange={(e) => void onSwitchOrg(e.target.value)}
              >
                {organizations.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name} ({org.role})
                  </option>
                ))}
              </select>
            )}
            <span
              className={`inline-flex items-center gap-1.5 text-xs ${
                status === 'open' ? 'text-green-600' : 'text-gray-400'
              }`}
              title={`Realtime: ${status}`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  status === 'open' ? 'bg-green-500' : status === 'connecting' ? 'bg-yellow-400' : 'bg-gray-300'
                }`}
              />
              {status === 'open' ? 'Live' : status === 'connecting' ? 'Connecting' : 'Offline'}
            </span>
          </div>

          <div className="flex items-center gap-3">
            <div className="hidden text-right sm:block">
              <p className="text-sm font-medium text-gray-900">{user?.name ?? 'Unknown'}</p>
              <p className="text-xs text-gray-500">{currentOrganization?.role ?? ''}</p>
            </div>
            <button
              onClick={() => void onLogout()}
              className="rounded-lg p-2 text-gray-500 hover:bg-gray-100 hover:text-gray-700"
              title="Sign out"
              aria-label="Sign out"
            >
              <LogOut className="h-5 w-5" />
            </button>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
