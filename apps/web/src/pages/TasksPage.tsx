import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckSquare, Plus, Search, Play, XCircle, RefreshCw, Clock, AlertCircle, CheckCircle2, Pause } from 'lucide-react';
import type { SafeEmployee, SafeTask } from '@ai-coworker/shared';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../auth/AuthContext';
import { useRealtime } from '../hooks/useRealtime';
import { reduceTaskEvent, type TaskRow } from '../lib/events';

const STATUS_CONFIG: Record<string, { label: string; color: string; icon: React.ElementType }> = {
  draft: { label: 'Draft', color: 'bg-gray-100 text-gray-700', icon: Pause },
  pending: { label: 'Pending', color: 'bg-yellow-100 text-yellow-700', icon: Clock },
  queued: { label: 'Queued', color: 'bg-blue-100 text-blue-700', icon: Clock },
  running: { label: 'Running', color: 'bg-indigo-100 text-indigo-700', icon: Play },
  waiting_for_input: { label: 'Needs approval', color: 'bg-orange-100 text-orange-700', icon: Pause },
  completed: { label: 'Completed', color: 'bg-green-100 text-green-700', icon: CheckCircle2 },
  failed: { label: 'Failed', color: 'bg-red-100 text-red-700', icon: AlertCircle },
  cancelled: { label: 'Cancelled', color: 'bg-gray-100 text-gray-500', icon: XCircle },
};

export function TasksPage(): JSX.Element {
  const { currentOrganization } = useAuth();
  const orgId = currentOrganization?.id;
  const queryClient = useQueryClient();
  const { subscribe } = useRealtime();

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<TaskRow[]>([]);
  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState({ title: '', description: '', priority: 'normal', employeeId: '' });
  const [formError, setFormError] = useState<string | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ['tasks', orgId, statusFilter, search, page],
    enabled: Boolean(orgId),
    queryFn: async () => {
      const params = new URLSearchParams({ page: String(page), limit: '20' });
      if (statusFilter) params.set('status', statusFilter);
      if (search) params.set('search', search);
      const res = await api.get<SafeTask[]>(`/organizations/${orgId}/tasks?${params.toString()}`);
      return res;
    },
    // Authoritative convergence: poll while any visible task is non-terminal, so
    // the UI stays correct even when the realtime socket is unavailable.
    refetchInterval: (query) => {
      const tasks = query.state.data?.data ?? [];
      const active = tasks.some(
        (t) => !['completed', 'failed', 'cancelled'].includes(t.status)
      );
      return active ? 4_000 : false;
    },
  });

  const employeesQuery = useQuery({
    queryKey: ['employees', orgId],
    enabled: Boolean(orgId),
    queryFn: async () => {
      const res = await api.get<SafeEmployee[]>(`/organizations/${orgId}/employees?status=active&limit=100`);
      return res.data;
    },
  });

  useEffect(() => {
    if (!data) return;
    setRows(
      data.data.map((task) => ({
        id: task.id,
        title: task.title,
        description: task.description,
        status: task.status,
        priority: task.priority,
        ...(task.assignedEmployeeId ? { assignedEmployeeId: task.assignedEmployeeId } : {}),
        ...(task.assignedEmployeeName ? { assignedEmployeeName: task.assignedEmployeeName } : {}),
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        ...(task.progress !== undefined ? { progress: task.progress } : {}),
        ...(task.error ? { error: task.error } : {}),
      }))
    );
  }, [data]);

  // Apply live events to the visible rows.
  useEffect(
    () =>
      subscribe((event) => {
        if (!event.taskId) return;
        setRows((current) => reduceTaskEvent(current, event));
      }),
    [subscribe]
  );

  const createMutation = useMutation({
    mutationFn: async () => {
      if (!orgId) throw new Error('No organization');
      return api.post<SafeTask>(`/organizations/${orgId}/tasks`, {
        title: form.title,
        description: form.description,
        priority: form.priority,
        ...(form.employeeId ? { assignedEmployeeId: form.employeeId } : {}),
      });
    },
    onSuccess: () => {
      setShowCreate(false);
      setForm({ title: '', description: '', priority: 'normal', employeeId: '' });
      void queryClient.invalidateQueries({ queryKey: ['tasks', orgId] });
    },
    onError: (err) => setFormError(err instanceof ApiError ? err.message : 'Failed to create task'),
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['tasks', orgId] });

  const queueMutation = useMutation({
    mutationFn: async (taskId: string) => api.post(`/organizations/${orgId}/tasks/${taskId}/queue`),
    onSuccess: invalidate,
  });
  const cancelMutation = useMutation({
    mutationFn: async (taskId: string) => api.post(`/organizations/${orgId}/tasks/${taskId}/cancel`),
    onSuccess: invalidate,
  });
  const retryMutation = useMutation({
    mutationFn: async (taskId: string) => api.post(`/organizations/${orgId}/tasks/${taskId}/retry`),
    onSuccess: invalidate,
  });

  const pagination = data?.pagination;
  const totalPages = useMemo(() => pagination?.totalPages ?? 1, [pagination]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Task Center</h1>
          <p className="mt-1 text-sm text-gray-500">Live execution status for {currentOrganization?.name}</p>
        </div>
        <button className="btn-primary flex items-center gap-2" onClick={() => setShowCreate(true)} disabled={!orgId}>
          <Plus className="h-4 w-4" />
          New Task
        </button>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input
            className="input pl-9"
            placeholder="Search tasks…"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
          />
        </div>
        <select
          className="input w-auto"
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value);
            setPage(1);
          }}
          aria-label="Filter by status"
        >
          <option value="">All statuses</option>
          {Object.entries(STATUS_CONFIG).map(([key, cfg]) => (
            <option key={key} value={key}>{cfg.label}</option>
          ))}
        </select>
      </div>

      {isLoading ? (
        <div className="card py-16 text-center text-gray-500">Loading tasks…</div>
      ) : error ? (
        <div className="card py-16 text-center text-red-600">{(error as Error).message}</div>
      ) : rows.length === 0 ? (
        <div className="card">
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <div className="rounded-full bg-gray-100 p-4">
              <CheckSquare className="h-8 w-8 text-gray-400" />
            </div>
            <h3 className="mt-4 text-lg font-medium text-gray-900">No tasks found</h3>
            <p className="mt-2 max-w-sm text-sm text-gray-500">
              {search || statusFilter ? 'Adjust your filters.' : 'Create a task and assign it to an AI employee.'}
            </p>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {rows.map((task) => {
            const cfg = STATUS_CONFIG[task.status] ?? STATUS_CONFIG.draft!;
            const Icon = cfg.icon;
            return (
              <div key={task.id} className="card flex items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link to={`/tasks/${task.id}`} className="truncate font-semibold text-gray-900 hover:underline">
                      {task.title}
                    </Link>
                    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${cfg.color}`}>
                      <Icon className="mr-1 h-3 w-3" />
                      {cfg.label}
                    </span>
                    <span className="text-xs text-gray-500">{task.priority}</span>
                  </div>
                  <p className="mt-1 line-clamp-1 text-sm text-gray-500">{task.description}</p>
                  <div className="mt-1 flex flex-wrap gap-3 text-xs text-gray-400">
                    <span>{new Date(task.createdAt).toLocaleString()}</span>
                    {task.assignedEmployeeName && <span>→ {task.assignedEmployeeName}</span>}
                    {task.progress !== undefined && <span>{task.progress}%</span>}
                  </div>
                  {task.error && <p className="mt-1 text-xs text-red-500">{task.error}</p>}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {['draft', 'pending'].includes(task.status) && task.assignedEmployeeId && (
                    <button
                      className="rounded p-1.5 text-gray-400 hover:bg-blue-50 hover:text-blue-600"
                      title="Queue for execution"
                      onClick={() => queueMutation.mutate(task.id)}
                      disabled={queueMutation.isPending}
                    >
                      <Play className="h-4 w-4" />
                    </button>
                  )}
                  {task.status === 'failed' && (
                    <button
                      className="rounded p-1.5 text-gray-400 hover:bg-green-50 hover:text-green-600"
                      title="Retry"
                      onClick={() => retryMutation.mutate(task.id)}
                      disabled={retryMutation.isPending}
                    >
                      <RefreshCw className="h-4 w-4" />
                    </button>
                  )}
                  {!['completed', 'cancelled', 'failed'].includes(task.status) && (
                    <button
                      className="rounded p-1.5 text-gray-400 hover:bg-red-50 hover:text-red-600"
                      title="Cancel"
                      onClick={() => cancelMutation.mutate(task.id)}
                      disabled={cancelMutation.isPending}
                    >
                      <XCircle className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-3">
          <button className="btn-secondary text-sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            Previous
          </button>
          <span className="text-sm text-gray-500">Page {page} of {totalPages}</span>
          <button className="btn-secondary text-sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
            Next
          </button>
        </div>
      )}

      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-lg rounded-xl bg-white p-6 shadow-xl">
            <h2 className="text-lg font-semibold text-gray-900">New task</h2>

            <label className="mt-4 mb-1 block text-sm font-medium text-gray-700" htmlFor="task-title">Title</label>
            <input
              id="task-title"
              className="input"
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />

            <label className="mt-3 mb-1 block text-sm font-medium text-gray-700" htmlFor="task-desc">Description</label>
            <textarea
              id="task-desc"
              className="input min-h-[100px]"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />

            <div className="mt-3 grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700" htmlFor="task-priority">Priority</label>
                <select
                  id="task-priority"
                  className="input"
                  value={form.priority}
                  onChange={(e) => setForm({ ...form, priority: e.target.value })}
                >
                  {['low', 'normal', 'high', 'urgent'].map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700" htmlFor="task-employee">Employee</label>
                <select
                  id="task-employee"
                  className="input"
                  value={form.employeeId}
                  onChange={(e) => setForm({ ...form, employeeId: e.target.value })}
                >
                  <option value="">Unassigned</option>
                  {(employeesQuery.data ?? []).map((emp) => (
                    <option key={emp.id} value={emp.id}>{emp.name}</option>
                  ))}
                </select>
              </div>
            </div>

            {formError && <p className="mt-3 text-sm text-red-600">{formError}</p>}

            <div className="mt-6 flex justify-end gap-3">
              <button className="btn-secondary" onClick={() => setShowCreate(false)}>Cancel</button>
              <button
                className="btn-primary"
                disabled={!form.title || !form.description || createMutation.isPending}
                onClick={() => createMutation.mutate()}
              >
                {createMutation.isPending ? 'Creating…' : 'Create task'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
