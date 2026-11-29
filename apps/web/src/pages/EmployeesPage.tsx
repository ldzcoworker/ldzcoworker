import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Users, Plus } from 'lucide-react';
import type { SafeEmployee } from '@ai-coworker/shared';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../auth/AuthContext';

interface ToolView {
  name: string;
  riskLevel: string;
}

const STATUS_STYLES: Record<string, string> = {
  draft: 'bg-gray-100 text-gray-700',
  active: 'bg-green-100 text-green-700',
  paused: 'bg-yellow-100 text-yellow-700',
  archived: 'bg-gray-100 text-gray-500',
};

const EMPTY_FORM = {
  name: '',
  description: '',
  systemPrompt: '',
  providerType: 'deepseek',
  modelName: 'deepseek-chat',
  temperature: 0.7,
  maxTokens: 4096,
  maxSteps: 10,
  timeoutSeconds: 300,
  maxCostUsd: 1,
  allowedTools: [] as string[],
};

export function EmployeesPage(): JSX.Element {
  const { currentOrganization } = useAuth();
  const orgId = currentOrganization?.id;
  const canManage = currentOrganization?.role === 'owner' || currentOrganization?.role === 'admin';
  const queryClient = useQueryClient();

  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [error, setError] = useState<string | null>(null);

  const employeesQuery = useQuery({
    queryKey: ['employees', orgId],
    enabled: Boolean(orgId),
    queryFn: async () => {
      const res = await api.get<SafeEmployee[]>(`/organizations/${orgId}/employees?limit=100`);
      return res.data;
    },
  });

  const toolsQuery = useQuery({
    queryKey: ['tools', orgId],
    enabled: Boolean(orgId && showCreate),
    queryFn: async () => {
      const res = await api.get<ToolView[]>(`/organizations/${orgId}/tools`);
      return res.data;
    },
  });

  const createMutation = useMutation({
    mutationFn: async () =>
      api.post<SafeEmployee>(`/organizations/${orgId}/employees`, {
        name: form.name,
        ...(form.description ? { description: form.description } : {}),
        systemPrompt: form.systemPrompt,
        providerType: form.providerType,
        modelName: form.modelName,
        temperature: form.temperature,
        maxTokens: form.maxTokens,
        maxSteps: form.maxSteps,
        timeoutSeconds: form.timeoutSeconds,
        maxCostUsd: form.maxCostUsd,
        allowedTools: form.allowedTools,
        status: 'active',
      }),
    onSuccess: () => {
      setShowCreate(false);
      setForm(EMPTY_FORM);
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ['employees', orgId] });
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Failed to create employee'),
  });

  const employees = employeesQuery.data ?? [];

  const toggleTool = (name: string) => {
    setForm((prev) => ({
      ...prev,
      allowedTools: prev.allowedTools.includes(name)
        ? prev.allowedTools.filter((t) => t !== name)
        : [...prev.allowedTools, name],
    }));
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">AI Employees</h1>
          <p className="mt-1 text-sm text-gray-500">Configure models, prompts, tools and limits.</p>
        </div>
        {canManage && (
          <button className="btn-primary flex items-center gap-2" onClick={() => setShowCreate(true)}>
            <Plus className="h-4 w-4" /> Add employee
          </button>
        )}
      </div>

      {employeesQuery.isLoading ? (
        <div className="card py-16 text-center text-gray-500">Loading employees…</div>
      ) : employees.length === 0 ? (
        <div className="card">
          <div className="flex flex-col items-center py-16 text-center">
            <div className="rounded-full bg-gray-100 p-4">
              <Users className="h-8 w-8 text-gray-400" />
            </div>
            <h3 className="mt-4 text-lg font-medium text-gray-900">No employees yet</h3>
            <p className="mt-2 max-w-sm text-sm text-gray-500">
              Create an AI employee, then assign tasks. A matching LLM provider must be configured first.
            </p>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {employees.map((employee) => (
            <Link
              key={employee.id}
              to={`/employees/${employee.id}`}
              className="card transition-colors hover:border-primary-300"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate font-semibold text-gray-900">{employee.name}</h3>
                  <p className="mt-0.5 truncate text-sm text-gray-500">
                    {employee.description ?? employee.modelName}
                  </p>
                </div>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${STATUS_STYLES[employee.status] ?? 'bg-gray-100'}`}>
                  {employee.status}
                </span>
              </div>
              <div className="mt-3 flex flex-wrap gap-2 text-xs text-gray-500">
                <span className="rounded bg-gray-100 px-2 py-0.5">{employee.providerType}</span>
                <span className="rounded bg-gray-100 px-2 py-0.5">{employee.modelName}</span>
                <span className="rounded bg-gray-100 px-2 py-0.5">{employee.allowedTools.length} tools</span>
                <span className="rounded bg-gray-100 px-2 py-0.5">max {employee.maxSteps} steps</span>
              </div>
            </Link>
          ))}
        </div>
      )}

      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4">
          <div className="my-8 w-full max-w-2xl rounded-xl bg-white p-6 shadow-xl">
            <h2 className="text-lg font-semibold text-gray-900">New AI employee</h2>

            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Name" id="emp-name">
                <input id="emp-name" className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </Field>
              <Field label="Provider" id="emp-provider">
                <select
                  id="emp-provider"
                  className="input"
                  value={form.providerType}
                  onChange={(e) => setForm({ ...form, providerType: e.target.value })}
                >
                  {['deepseek', 'qwen', 'openai', 'openai-compatible'].map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </Field>
              <Field label="Model" id="emp-model">
                <input id="emp-model" className="input" value={form.modelName} onChange={(e) => setForm({ ...form, modelName: e.target.value })} />
              </Field>
              <Field label="Max steps" id="emp-steps">
                <input
                  id="emp-steps"
                  type="number"
                  min={1}
                  max={100}
                  className="input"
                  value={form.maxSteps}
                  onChange={(e) => setForm({ ...form, maxSteps: Number(e.target.value) })}
                />
              </Field>
            </div>

            <Field label="Description" id="emp-description">
              <input id="emp-description" className="input" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </Field>

            <Field label="System prompt" id="emp-prompt">
              <textarea
                id="emp-prompt"
                className="input min-h-[110px]"
                value={form.systemPrompt}
                onChange={(e) => setForm({ ...form, systemPrompt: e.target.value })}
                placeholder="You are a product researcher…"
              />
            </Field>

            <div className="mt-3">
              <p className="mb-2 text-sm font-medium text-gray-700">Allowed tools</p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {(toolsQuery.data ?? []).map((tool) => (
                  <label key={tool.name} className="flex items-center gap-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      className="h-4 w-4 rounded border-gray-300"
                      checked={form.allowedTools.includes(tool.name)}
                      onChange={() => toggleTool(tool.name)}
                    />
                    <span className="truncate">{tool.name}</span>
                    <span className="text-xs text-gray-400">{tool.riskLevel}</span>
                  </label>
                ))}
                {(toolsQuery.data ?? []).length === 0 && (
                  <p className="text-sm text-gray-500">No tools available.</p>
                )}
              </div>
            </div>

            {error && <p className="mt-3 text-sm text-red-600">{error}</p>}

            <div className="mt-6 flex justify-end gap-3">
              <button className="btn-secondary" onClick={() => setShowCreate(false)}>Cancel</button>
              <button
                className="btn-primary"
                disabled={!form.name || !form.systemPrompt || createMutation.isPending}
                onClick={() => createMutation.mutate()}
              >
                {createMutation.isPending ? 'Creating…' : 'Create employee'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Field({ label, id, children }: { label: string; id: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="mt-3">
      <label className="mb-1 block text-sm font-medium text-gray-700" htmlFor={id}>{label}</label>
      {children}
    </div>
  );
}
