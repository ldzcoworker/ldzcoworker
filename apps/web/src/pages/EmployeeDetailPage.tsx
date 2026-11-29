import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Play, Pause } from 'lucide-react';
import type { SafeEmployee, SafeTask } from '@ai-coworker/shared';
import { api } from '../lib/api';
import { useAuth } from '../auth/AuthContext';

export function EmployeeDetailPage(): JSX.Element {
  const { employeeId } = useParams<{ employeeId: string }>();
  const { currentOrganization } = useAuth();
  const orgId = currentOrganization?.id;
  const canManage = currentOrganization?.role === 'owner' || currentOrganization?.role === 'admin';
  const queryClient = useQueryClient();

  const employeeQuery = useQuery({
    queryKey: ['employee', orgId, employeeId],
    enabled: Boolean(orgId && employeeId),
    queryFn: async () => {
      const res = await api.get<SafeEmployee>(`/organizations/${orgId}/employees/${employeeId}`);
      return res.data;
    },
  });

  const tasksQuery = useQuery({
    queryKey: ['employee-tasks', orgId, employeeId],
    enabled: Boolean(orgId && employeeId),
    queryFn: async () => {
      const res = await api.get<SafeTask[]>(
        `/organizations/${orgId}/tasks?assignedEmployeeId=${employeeId}&limit=20`
      );
      return res.data;
    },
  });

  const statusMutation = useMutation({
    mutationFn: async (status: 'active' | 'paused') =>
      api.post(`/organizations/${orgId}/employees/${employeeId}/status`, { status }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['employee', orgId, employeeId] });
      void queryClient.invalidateQueries({ queryKey: ['employees', orgId] });
    },
  });

  const employee = employeeQuery.data;

  if (employeeQuery.isLoading) {
    return <div className="card py-16 text-center text-gray-500">Loading employee…</div>;
  }
  if (!employee) {
    return <div className="card py-16 text-center text-red-600">Employee not found.</div>;
  }

  return (
    <div className="space-y-6">
      <div>
        <Link to="/employees" className="mb-2 inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700">
          <ArrowLeft className="h-4 w-4" /> Back to employees
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">{employee.name}</h1>
            <p className="mt-1 text-sm text-gray-500">{employee.description ?? 'No description'}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className="rounded-full bg-gray-100 px-3 py-1 text-xs font-medium text-gray-700">
              {employee.status}
            </span>
            {canManage && employee.status === 'active' && (
              <button
                className="btn-secondary flex items-center gap-2"
                onClick={() => statusMutation.mutate('paused')}
                disabled={statusMutation.isPending}
              >
                <Pause className="h-4 w-4" /> Pause
              </button>
            )}
            {canManage && ['paused', 'draft'].includes(employee.status) && (
              <button
                className="btn-secondary flex items-center gap-2"
                onClick={() => statusMutation.mutate('active')}
                disabled={statusMutation.isPending}
              >
                <Play className="h-4 w-4" /> Activate
              </button>
            )}
          </div>
        </div>
      </div>

      <section className="card">
        <h2 className="text-lg font-semibold text-gray-900">Configuration</h2>
        <dl className="mt-4 grid grid-cols-2 gap-4 text-sm md:grid-cols-4">
          <Stat label="Provider" value={employee.providerType} />
          <Stat label="Model" value={employee.modelName} />
          <Stat label="Temperature" value={String(employee.temperature)} />
          <Stat label="Max tokens" value={String(employee.maxTokens)} />
          <Stat label="Max steps" value={String(employee.maxSteps)} />
          <Stat label="Timeout" value={`${employee.timeoutSeconds}s`} />
          <Stat label="Max cost" value={`$${employee.maxCostUsd}`} />
          <Stat label="Version" value={String(employee.version)} />
        </dl>
      </section>

      <section className="card">
        <h2 className="text-lg font-semibold text-gray-900">System prompt</h2>
        <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-gray-50 p-4 text-sm text-gray-700">
          {employee.systemPrompt}
        </pre>
      </section>

      <section className="card">
        <h2 className="text-lg font-semibold text-gray-900">Allowed tools</h2>
        {employee.allowedTools.length === 0 ? (
          <p className="mt-2 text-sm text-gray-500">
            No tools allowed. This employee can only reason and produce text.
          </p>
        ) : (
          <div className="mt-3 flex flex-wrap gap-2">
            {employee.allowedTools.map((tool) => (
              <span key={tool} className="rounded-full bg-gray-100 px-3 py-1 text-xs text-gray-700">
                {tool}
              </span>
            ))}
          </div>
        )}
      </section>

      <section className="card">
        <h2 className="text-lg font-semibold text-gray-900">Recent tasks</h2>
        {tasksQuery.isLoading ? (
          <p className="mt-2 text-sm text-gray-500">Loading…</p>
        ) : (tasksQuery.data ?? []).length === 0 ? (
          <p className="mt-2 text-sm text-gray-500">No tasks assigned yet.</p>
        ) : (
          <ul className="mt-3 divide-y divide-gray-100">
            {(tasksQuery.data ?? []).map((task) => (
              <li key={task.id} className="flex items-center justify-between gap-3 py-2">
                <Link to={`/tasks/${task.id}`} className="truncate text-sm font-medium text-gray-900 hover:underline">
                  {task.title}
                </Link>
                <span className="shrink-0 rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600">
                  {task.status}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-gray-500">{label}</dt>
      <dd className="mt-0.5 font-medium text-gray-900">{value}</dd>
    </div>
  );
}
