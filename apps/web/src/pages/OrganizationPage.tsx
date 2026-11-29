import { Building2, Plus } from 'lucide-react';

export function OrganizationPage() {
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Organization</h1>
          <p className="mt-1 text-sm text-gray-500">Departments and reporting structure</p>
        </div>
        <button className="btn-primary flex items-center gap-2">
          <Plus className="h-4 w-4" />
          Add Department
        </button>
      </div>

      {/* Organization Chart Placeholder */}
      <div className="card">
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <div className="rounded-full bg-gray-100 p-4">
            <Building2 className="h-8 w-8 text-gray-400" />
          </div>
          <h3 className="mt-4 text-lg font-medium text-gray-900">No departments yet</h3>
          <p className="mt-2 max-w-sm text-sm text-gray-500">
            Create departments to organize your AI employees. Each department can have a manager and
            multiple specialized workers.
          </p>
          <button className="btn-primary mt-6 flex items-center gap-2">
            <Plus className="h-4 w-4" />
            Create First Department
          </button>
        </div>
      </div>

      {/* Example Org Structure (for future use) */}
      <div className="hidden">
        <div className="card">
          <h2 className="text-lg font-semibold text-gray-900">Organization Chart</h2>
          <div className="mt-6 flex flex-col items-center">
            <div className="rounded-lg border border-primary-200 bg-primary-50 px-6 py-3 text-center">
              <p className="text-sm font-medium text-primary-700">Owner (You)</p>
            </div>
            <div className="h-8 w-px bg-gray-300" />
            <div className="rounded-lg border border-gray-200 bg-white px-6 py-3 text-center">
              <p className="text-sm font-medium text-gray-900">AI CEO / Orchestrator</p>
            </div>
            <div className="h-8 w-px bg-gray-300" />
            <div className="flex gap-4">
              {['Research', 'Creative', 'E-commerce', 'Operations'].map((dept) => (
                <div
                  key={dept}
                  className="rounded-lg border border-gray-200 bg-white px-4 py-2 text-center"
                >
                  <p className="text-xs font-medium text-gray-700">{dept}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
