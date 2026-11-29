import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Wrench, ShieldAlert, Clock, Users } from 'lucide-react';
import type { SafeEmployee } from '@ai-coworker/shared';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../auth/AuthContext';

interface ToolView {
  name: string;
  version: string;
  description: string;
  category: string;
  riskLevel: string;
  requiresApproval: boolean;
  idempotent: boolean;
  enabled: boolean;
  overrides?: { requiresApproval?: boolean; maxDurationMs?: number; maxOutputBytes?: number };
  hasOrgConfig: boolean;
}

interface OrgView {
  id: string;
  name: string;
  settings?: {
    toolPolicy?: {
      maxRiskLevel?: string;
      disabledTools?: string[];
      allowedDomains?: string[];
    };
  };
}

const RISK_ORDER = ['read', 'write_reversible', 'external_action', 'financial'] as const;

export function ToolsPage(): JSX.Element {
  const { currentOrganization } = useAuth();
  const orgId = currentOrganization?.id;
  const canManage = currentOrganization?.role === 'owner' || currentOrganization?.role === 'admin';
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const toolsQuery = useQuery({
    queryKey: ['tools', orgId],
    enabled: Boolean(orgId),
    queryFn: async () => {
      const res = await api.get<ToolView[]>(`/organizations/${orgId}/tools`);
      return res.data;
    },
  });

  const orgQuery = useQuery({
    queryKey: ['organization', orgId],
    enabled: Boolean(orgId),
    queryFn: async () => {
      const res = await api.get<OrgView>(`/organizations/${orgId}`);
      return res.data;
    },
  });

  const employeesQuery = useQuery({
    queryKey: ['employees', orgId],
    enabled: Boolean(orgId),
    queryFn: async () => {
      const res = await api.get<SafeEmployee[]>(`/organizations/${orgId}/employees?limit=100`);
      return res.data;
    },
  });

  const invalidateTools = () => queryClient.invalidateQueries({ queryKey: ['tools', orgId] });

  const toggleMutation = useMutation({
    mutationFn: async (input: { name: string; enabled: boolean }) =>
      api.patch(`/organizations/${orgId}/tools/${encodeURIComponent(input.name)}`, {
        enabled: input.enabled,
      }),
    onSuccess: () => {
      setError(null);
      void invalidateTools();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Update failed'),
  });

  const approvalMutation = useMutation({
    mutationFn: async (input: { name: string; requiresApproval: boolean }) =>
      api.patch(`/organizations/${orgId}/tools/${encodeURIComponent(input.name)}`, {
        overrides: { requiresApproval: input.requiresApproval },
      }),
    onSuccess: () => {
      setError(null);
      void invalidateTools();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Update failed'),
  });

  const riskMutation = useMutation({
    mutationFn: async (maxRiskLevel: string) =>
      api.patch(`/organizations/${orgId}`, { settings: { toolPolicy: { maxRiskLevel } } }),
    onSuccess: () => {
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ['organization', orgId] });
      void invalidateTools();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Update failed'),
  });

  const tools = toolsQuery.data ?? [];
  const maxRisk = orgQuery.data?.settings?.toolPolicy?.maxRiskLevel ?? 'financial';

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Tools</h1>
        <p className="mt-1 text-sm text-gray-500">
          Tools are defined in code. Organizations control availability, approval requirements and risk limits.
        </p>
      </div>

      <div className="card flex flex-wrap items-center gap-4">
        <ShieldAlert className="h-5 w-5 text-amber-500" />
        <div className="flex-1">
          <p className="text-sm font-medium text-gray-900">Risk ceiling</p>
          <p className="text-xs text-gray-500">Tools above this risk level are always denied.</p>
        </div>
        <select
          className="input w-auto"
          aria-label="Maximum risk level"
          value={maxRisk}
          disabled={!canManage}
          onChange={(e) => riskMutation.mutate(e.target.value)}
        >
          {RISK_ORDER.map((risk) => (
            <option key={risk} value={risk}>{risk}</option>
          ))}
        </select>
      </div>

      {error && <div className="card border-red-200 bg-red-50 text-sm text-red-700">{error}</div>}

      <div className="space-y-3">
        {toolsQuery.isLoading ? (
          <div className="card text-sm text-gray-500">Loading tools…</div>
        ) : tools.length === 0 ? (
          <div className="card py-12 text-center text-sm text-gray-500">No tools registered.</div>
        ) : (
          tools.map((tool) => {
            const riskIndex = RISK_ORDER.indexOf(tool.riskLevel as (typeof RISK_ORDER)[number]);
            const maxIndex = RISK_ORDER.indexOf(maxRisk as (typeof RISK_ORDER)[number]);
            const blocked = riskIndex > maxIndex;

            return (
              <div key={tool.name} className="card">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Wrench className="h-4 w-4 text-gray-400" />
                      <h2 className="font-semibold text-gray-900">{tool.name}</h2>
                      <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600">
                        v{tool.version}
                      </span>
                      <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600">
                        {tool.category}
                      </span>
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-700">
                        {tool.riskLevel}
                      </span>
                      {tool.requiresApproval && (
                        <span className="rounded-full bg-orange-100 px-2 py-0.5 text-xs text-orange-700">
                          approval required
                        </span>
                      )}
                      {blocked && (
                        <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs text-red-700">
                          blocked by risk ceiling
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-sm text-gray-500">{tool.description}</p>
                  </div>

                  <div className="flex items-center gap-4">
                    <label className="flex items-center gap-2 text-sm text-gray-600">
                      <input
                        type="checkbox"
                        className="h-4 w-4 rounded border-gray-300"
                        checked={tool.enabled}
                        disabled={!canManage || toggleMutation.isPending}
                        onChange={(e) => toggleMutation.mutate({ name: tool.name, enabled: e.target.checked })}
                      />
                      Enabled
                    </label>
                    <label className="flex items-center gap-2 text-sm text-gray-600">
                      <input
                        type="checkbox"
                        className="h-4 w-4 rounded border-gray-300"
                        checked={tool.requiresApproval}
                        disabled={!canManage || approvalMutation.isPending}
                        onChange={(e) =>
                          approvalMutation.mutate({ name: tool.name, requiresApproval: e.target.checked })
                        }
                      />
                      Require approval
                    </label>
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-gray-100 pt-3 text-xs text-gray-500">
                  <Clock className="h-3 w-3" />
                  <span>{tool.idempotent ? 'idempotent' : 'not idempotent'}</span>
                  <Users className="ml-3 h-3 w-3" />
                  <span>
                    used by{' '}
                    {(employeesQuery.data ?? []).filter((e) => e.allowedTools.includes(tool.name)).length}{' '}
                    employee(s)
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
