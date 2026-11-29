import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldCheck, ShieldAlert, Check, X, Clock } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../auth/AuthContext';
import { useRealtime } from '../hooks/useRealtime';

interface ApprovalView {
  id: string;
  taskId: string;
  toolName: string;
  toolVersion: string;
  riskLevel: string;
  reason: string;
  arguments: Record<string, unknown>;
  status: string;
  requestedAt: string;
  expiresAt: string;
  decidedAt?: string;
  decisionNote?: string;
}

const STATUS_STYLES: Record<string, string> = {
  pending: 'bg-amber-100 text-amber-700',
  approved: 'bg-green-100 text-green-700',
  rejected: 'bg-red-100 text-red-700',
  expired: 'bg-gray-100 text-gray-600',
  cancelled: 'bg-gray-100 text-gray-600',
};

export function ApprovalsPage(): JSX.Element {
  const { currentOrganization } = useAuth();
  const orgId = currentOrganization?.id;
  const canDecide = currentOrganization?.role === 'owner' || currentOrganization?.role === 'admin';
  const queryClient = useQueryClient();
  const { subscribe } = useRealtime();

  const [statusFilter, setStatusFilter] = useState('pending');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);

  const approvalsQuery = useQuery({
    queryKey: ['approvals', orgId, statusFilter],
    enabled: Boolean(orgId),
    queryFn: async () => {
      const params = new URLSearchParams({ limit: '50' });
      if (statusFilter) params.set('status', statusFilter);
      const res = await api.get<ApprovalView[]>(`/organizations/${orgId}/approvals?${params.toString()}`);
      return res.data;
    },
    // Expired requests are swept lazily server-side; poll so the list reflects it.
    refetchInterval: 15_000,
  });

  // New approval requests appear live.
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === 'approval.required') {
          void queryClient.invalidateQueries({ queryKey: ['approvals', orgId] });
        }
      }),
    [subscribe, queryClient, orgId]
  );

  const onDecisionSuccess = () => {
    setNote('');
    setActionError(null);
    void queryClient.invalidateQueries({ queryKey: ['approvals', orgId] });
  };

  const approveMutation = useMutation({
    mutationFn: async (approvalId: string) =>
      api.post(`/organizations/${orgId}/approvals/${approvalId}/approve`, {
        ...(note ? { note } : {}),
      }),
    onSuccess: onDecisionSuccess,
    onError: (err) => setActionError(err instanceof ApiError ? err.message : 'Action failed'),
  });

  const rejectMutation = useMutation({
    mutationFn: async (approvalId: string) =>
      api.post(`/organizations/${orgId}/approvals/${approvalId}/reject`, {
        ...(note ? { note } : {}),
      }),
    onSuccess: onDecisionSuccess,
    onError: (err) => setActionError(err instanceof ApiError ? err.message : 'Action failed'),
  });

  const approvals = approvalsQuery.data ?? [];
  const selected = approvals.find((a) => a.id === selectedId) ?? approvals[0] ?? null;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Approvals</h1>
          <p className="mt-1 text-sm text-gray-500">
            High-risk tool actions require human authorization{canDecide ? '' : ' (owners and admins only)'}.
          </p>
        </div>
        <select
          className="input w-auto"
          aria-label="Filter approvals"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="pending">Pending</option>
          <option value="">All</option>
          <option value="approved">Approved</option>
          <option value="rejected">Rejected</option>
          <option value="expired">Expired</option>
        </select>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-5">
        <div className="lg:col-span-2 space-y-2">
          {approvalsQuery.isLoading ? (
            <div className="card text-sm text-gray-500">Loading…</div>
          ) : approvals.length === 0 ? (
            <div className="card">
              <div className="flex flex-col items-center py-10 text-center">
                <ShieldCheck className="h-8 w-8 text-gray-300" />
                <p className="mt-3 text-sm text-gray-500">No approval requests.</p>
              </div>
            </div>
          ) : (
            approvals.map((approval) => (
              <button
                key={approval.id}
                onClick={() => setSelectedId(approval.id)}
                className={`w-full rounded-xl border p-4 text-left transition-colors ${
                  selected?.id === approval.id
                    ? 'border-primary-300 bg-primary-50'
                    : 'border-gray-200 bg-white hover:bg-gray-50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-gray-900">{approval.toolName}</span>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${STATUS_STYLES[approval.status] ?? 'bg-gray-100'}`}>
                    {approval.status}
                  </span>
                </div>
                <p className="mt-1 flex items-center gap-2 text-xs text-gray-500">
                  <ShieldAlert className="h-3 w-3" /> {approval.riskLevel}
                  <Clock className="ml-2 h-3 w-3" /> {new Date(approval.requestedAt).toLocaleString()}
                </p>
              </button>
            ))
          )}
        </div>

        <div className="lg:col-span-3">
          {!selected ? (
            <div className="card py-16 text-center text-sm text-gray-500">Select an approval to inspect.</div>
          ) : (
            <div className="card space-y-4">
              <div>
                <h2 className="text-lg font-semibold text-gray-900">{selected.toolName}</h2>
                <p className="text-sm text-gray-500">{selected.reason}</p>
              </div>

              <dl className="grid grid-cols-2 gap-3 text-sm">
                <div>
                  <dt className="text-xs uppercase text-gray-500">Risk</dt>
                  <dd className="font-medium text-gray-900">{selected.riskLevel}</dd>
                </div>
                <div>
                  <dt className="text-xs uppercase text-gray-500">Status</dt>
                  <dd className="font-medium text-gray-900">{selected.status}</dd>
                </div>
                <div>
                  <dt className="text-xs uppercase text-gray-500">Expires</dt>
                  <dd className="font-medium text-gray-900">{new Date(selected.expiresAt).toLocaleString()}</dd>
                </div>
                <div>
                  <dt className="text-xs uppercase text-gray-500">Task</dt>
                  <dd>
                    <Link to={`/tasks/${selected.taskId}`} className="font-medium text-primary-600 hover:underline">
                      View task
                    </Link>
                  </dd>
                </div>
              </dl>

              <div>
                <h3 className="mb-1 text-sm font-medium text-gray-700">Arguments</h3>
                <pre className="max-h-64 overflow-auto rounded-lg bg-gray-50 p-3 text-xs text-gray-700">
                  {JSON.stringify(selected.arguments, null, 2)}
                </pre>
              </div>

              {selected.status === 'pending' && canDecide && (
                <div className="space-y-3 border-t border-gray-200 pt-4">
                  <label className="block text-sm font-medium text-gray-700" htmlFor="decision-note">
                    Note (optional)
                  </label>
                  <textarea
                    id="decision-note"
                    className="input min-h-[70px]"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    maxLength={2000}
                  />
                  {actionError && <p className="text-sm text-red-600">{actionError}</p>}
                  <div className="flex gap-3">
                    <button
                      className="btn-primary flex items-center gap-2"
                      disabled={approveMutation.isPending}
                      onClick={() => approveMutation.mutate(selected.id)}
                    >
                      <Check className="h-4 w-4" /> Approve
                    </button>
                    <button
                      className="btn-secondary flex items-center gap-2 text-red-600"
                      disabled={rejectMutation.isPending}
                      onClick={() => rejectMutation.mutate(selected.id)}
                    >
                      <X className="h-4 w-4" /> Reject
                    </button>
                  </div>
                </div>
              )}

              {selected.status === 'pending' && !canDecide && (
                <p className="rounded-lg bg-gray-50 px-3 py-2 text-sm text-gray-600">
                  Only owners and admins can approve or reject this request.
                </p>
              )}

              {selected.decisionNote && (
                <div className="rounded-lg bg-gray-50 p-3 text-sm text-gray-700">
                  <span className="font-medium">Decision note: </span>
                  {selected.decisionNote}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
