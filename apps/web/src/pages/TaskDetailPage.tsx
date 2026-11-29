import { useEffect } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Play, RefreshCw, XCircle, Cpu, Wrench, ShieldCheck } from 'lucide-react';
import type { SafeTask, SafeTaskEvent } from '@ai-coworker/shared';
import { api } from '../lib/api';
import { useAuth } from '../auth/AuthContext';
import { useRealtime } from '../hooks/useRealtime';

interface ExecutionView {
  taskId: string;
  sessions: Array<{
    id: string;
    employeeId: string;
    employeeVersion: number;
    status: string;
    currentStep: number;
    startedAt: string;
    completedAt?: string;
    lastActivityAt: string;
  }>;
  steps: Array<{
    id: string;
    stepNumber: number;
    stepType: string;
    status: string;
    startedAt: string;
    completedAt: string;
    error?: string;
  }>;
  receipts: Array<{
    id: string;
    toolName: string;
    toolVersion: string;
    status: string;
    startedAt: string;
    completedAt?: string;
    errorCode?: string;
  }>;
  approvals: Array<{
    id: string;
    toolName: string;
    riskLevel: string;
    status: string;
    requestedAt: string;
    decidedAt?: string;
    expiresAt: string;
  }>;
}

const TERMINAL = ['completed', 'failed', 'cancelled'];

export function TaskDetailPage(): JSX.Element {
  const { taskId } = useParams<{ taskId: string }>();
  const { currentOrganization } = useAuth();
  const orgId = currentOrganization?.id;
  const queryClient = useQueryClient();
  const { subscribe } = useRealtime();

  const taskQuery = useQuery({
    queryKey: ['task', orgId, taskId],
    enabled: Boolean(orgId && taskId),
    queryFn: async () => {
      const res = await api.get<SafeTask>(`/organizations/${orgId}/tasks/${taskId}`);
      return res.data;
    },
    // Converge on authoritative state while the task is still active.
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status && !['completed', 'failed', 'cancelled'].includes(status) ? 4_000 : false;
    },
  });

  const eventsQuery = useQuery({
    queryKey: ['task-events', orgId, taskId],
    enabled: Boolean(orgId && taskId),
    queryFn: async () => {
      const res = await api.get<SafeTaskEvent[]>(`/organizations/${orgId}/tasks/${taskId}/events`);
      return res.data;
    },
  });

  const executionQuery = useQuery({
    queryKey: ['task-execution', orgId, taskId],
    enabled: Boolean(orgId && taskId),
    queryFn: async () => {
      const res = await api.get<ExecutionView>(`/organizations/${orgId}/tasks/${taskId}/execution`);
      return res.data;
    },
  });

  // Live refresh for this task only.
  useEffect(
    () =>
      subscribe((event) => {
        if (event.taskId !== taskId) return;
        void queryClient.invalidateQueries({ queryKey: ['task', orgId, taskId] });
        void queryClient.invalidateQueries({ queryKey: ['task-events', orgId, taskId] });
        void queryClient.invalidateQueries({ queryKey: ['task-execution', orgId, taskId] });
      }),
    [subscribe, queryClient, orgId, taskId]
  );

  const refreshTask = () => {
    void queryClient.invalidateQueries({ queryKey: ['task', orgId, taskId] });
    void queryClient.invalidateQueries({ queryKey: ['task-events', orgId, taskId] });
    void queryClient.invalidateQueries({ queryKey: ['task-execution', orgId, taskId] });
  };

  const queueMutation = useMutation({
    mutationFn: async () => api.post(`/organizations/${orgId}/tasks/${taskId}/queue`),
    onSuccess: refreshTask,
  });
  const cancelMutation = useMutation({
    mutationFn: async () => api.post(`/organizations/${orgId}/tasks/${taskId}/cancel`),
    onSuccess: refreshTask,
  });
  const retryMutation = useMutation({
    mutationFn: async () => api.post(`/organizations/${orgId}/tasks/${taskId}/retry`),
    onSuccess: refreshTask,
  });

  const task = taskQuery.data;
  const execution = executionQuery.data;

  if (taskQuery.isLoading) {
    return <div className="card py-16 text-center text-gray-500">Loading task…</div>;
  }
  if (!task) {
    return <div className="card py-16 text-center text-red-600">Task not found.</div>;
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <Link to="/tasks" className="mb-2 inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700">
            <ArrowLeft className="h-4 w-4" /> Back to tasks
          </Link>
          <h1 className="text-2xl font-bold text-gray-900">{task.title}</h1>
          <p className="mt-1 text-sm text-gray-500">{task.description}</p>
        </div>
        <div className="flex items-center gap-2">
          {['draft', 'pending', 'waiting_for_input'].includes(task.status) && task.assignedEmployeeId && (
            <button className="btn-secondary flex items-center gap-2" onClick={() => queueMutation.mutate()}>
              <Play className="h-4 w-4" /> Queue
            </button>
          )}
          {task.status === 'failed' && (
            <button className="btn-secondary flex items-center gap-2" onClick={() => retryMutation.mutate()}>
              <RefreshCw className="h-4 w-4" /> Retry
            </button>
          )}
          {!TERMINAL.includes(task.status) && (
            <button className="btn-secondary flex items-center gap-2" onClick={() => cancelMutation.mutate()}>
              <XCircle className="h-4 w-4" /> Cancel
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
        <Stat label="Status" value={task.status} />
        <Stat label="Priority" value={task.priority} />
        <Stat label="Employee" value={task.assignedEmployeeName ?? 'Unassigned'} />
        <Stat label="Created" value={new Date(task.createdAt).toLocaleString()} />
      </div>

      {task.error && (
        <div className="card border-red-200 bg-red-50 text-sm text-red-700">{task.error}</div>
      )}

      {/* Execution inspector */}
      <section className="card">
        <h2 className="flex items-center gap-2 text-lg font-semibold text-gray-900">
          <Cpu className="h-5 w-5 text-gray-400" /> Execution
        </h2>

        {!execution ? (
          <p className="mt-3 text-sm text-gray-500">Loading execution data…</p>
        ) : execution.sessions.length === 0 ? (
          <p className="mt-3 text-sm text-gray-500">No execution session yet. Queue the task to start.</p>
        ) : (
          <div className="mt-4 space-y-6">
            <div>
              <h3 className="text-sm font-medium text-gray-700">Sessions</h3>
              <div className="mt-2 space-y-2">
                {execution.sessions.map((session) => (
                  <div key={session.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-gray-200 px-3 py-2 text-sm">
                    <span className="font-mono text-xs text-gray-400">{session.id.slice(-8)}</span>
                    <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs">{session.status}</span>
                    <span className="text-gray-500">step {session.currentStep}</span>
                    <span className="text-gray-400">v{session.employeeVersion}</span>
                    <span className="text-gray-400">{new Date(session.startedAt).toLocaleTimeString()}</span>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <h3 className="text-sm font-medium text-gray-700">Steps</h3>
              {execution.steps.length === 0 ? (
                <p className="mt-1 text-sm text-gray-400">No steps recorded.</p>
              ) : (
                <ol className="mt-2 space-y-2">
                  {execution.steps.map((step) => (
                    <li key={step.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-gray-200 px-3 py-2 text-sm">
                      <span className="font-mono text-xs text-gray-400">#{step.stepNumber}</span>
                      <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs">{step.stepType}</span>
                      <span className={step.status === 'failed' ? 'text-red-600' : 'text-green-600'}>
                        {step.status}
                      </span>
                      {step.error && <span className="text-xs text-red-500">{step.error}</span>}
                      <span className="ml-auto text-xs text-gray-400">
                        {new Date(step.startedAt).toLocaleTimeString()}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </div>

            <div>
              <h3 className="flex items-center gap-2 text-sm font-medium text-gray-700">
                <Wrench className="h-4 w-4 text-gray-400" /> Tool receipts
              </h3>
              {execution.receipts.length === 0 ? (
                <p className="mt-1 text-sm text-gray-400">No tools were executed.</p>
              ) : (
                <div className="mt-2 space-y-2">
                  {execution.receipts.map((receipt) => (
                    <div key={receipt.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-gray-200 px-3 py-2 text-sm">
                      <span className="font-medium">{receipt.toolName}</span>
                      <span className="text-xs text-gray-400">v{receipt.toolVersion}</span>
                      <span className={receipt.status === 'completed' ? 'text-green-600' : 'text-red-600'}>
                        {receipt.status}
                      </span>
                      {receipt.errorCode && <span className="text-xs text-red-500">{receipt.errorCode}</span>}
                      <span className="ml-auto text-xs text-gray-400">
                        {new Date(receipt.startedAt).toLocaleTimeString()}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <h3 className="flex items-center gap-2 text-sm font-medium text-gray-700">
                <ShieldCheck className="h-4 w-4 text-gray-400" /> Approvals
              </h3>
              {execution.approvals.length === 0 ? (
                <p className="mt-1 text-sm text-gray-400">No approvals requested.</p>
              ) : (
                <div className="mt-2 space-y-2">
                  {execution.approvals.map((approval) => (
                    <div key={approval.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-gray-200 px-3 py-2 text-sm">
                      <span className="font-medium">{approval.toolName}</span>
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-700">
                        {approval.riskLevel}
                      </span>
                      <span>{approval.status}</span>
                      <Link to="/approvals" className="ml-auto text-xs text-primary-600 hover:underline">
                        Open approvals
                      </Link>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Task event timeline */}
      <section className="card">
        <h2 className="text-lg font-semibold text-gray-900">Timeline</h2>
        {eventsQuery.isLoading ? (
          <p className="mt-3 text-sm text-gray-500">Loading events…</p>
        ) : (eventsQuery.data ?? []).length === 0 ? (
          <p className="mt-3 text-sm text-gray-500">No events recorded.</p>
        ) : (
          <ol className="mt-4 space-y-3">
            {(eventsQuery.data ?? []).map((event) => (
              <li key={event.id} className="flex items-start gap-3">
                <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary-500" />
                <div>
                  <p className="text-sm font-medium text-gray-800">{event.eventType}</p>
                  <p className="text-xs text-gray-400">
                    {new Date(event.timestamp).toLocaleString()} · {event.actorType}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="card py-4">
      <p className="text-xs uppercase tracking-wide text-gray-500">{label}</p>
      <p className="mt-1 truncate text-sm font-medium text-gray-900">{value}</p>
    </div>
  );
}
