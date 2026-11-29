import { useQuery } from '@tanstack/react-query';
import { Users, CheckSquare, AlertCircle, TrendingUp, Clock } from 'lucide-react';

interface HealthStatus {
  status: 'healthy' | 'degraded' | 'unhealthy';
  timestamp: string;
  uptime: number;
  version: string;
  dependencies: {
    mongodb: { status: string; latencyMs?: number };
    redis: { status: string; latencyMs?: number };
    s3: { status: string; latencyMs?: number };
  };
}

async function fetchHealth(): Promise<HealthStatus> {
  const response = await fetch('/health');
  if (!response.ok) throw new Error('Failed to fetch health status');
  return response.json();
}

export function DashboardPage() {
  const { data: health, isLoading, error } = useQuery({
    queryKey: ['health'],
    queryFn: fetchHealth,
    refetchInterval: 30000, // Refetch every 30 seconds
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Dashboard</h1>
        <p className="mt-1 text-sm text-gray-500">Overview of your AI organization</p>
      </div>

      {/* System Status */}
      <div className="card">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">System Status</h2>
            <p className="text-sm text-gray-500">Infrastructure health overview</p>
          </div>
          {isLoading ? (
            <span className="inline-flex items-center rounded-full bg-gray-100 px-3 py-1 text-xs font-medium text-gray-600">
              Loading...
            </span>
          ) : error ? (
            <span className="inline-flex items-center rounded-full bg-red-100 px-3 py-1 text-xs font-medium text-red-700">
              Error
            </span>
          ) : (
            <span
              className={`inline-flex items-center rounded-full px-3 py-1 text-xs font-medium ${
                health?.status === 'healthy'
                  ? 'bg-green-100 text-green-700'
                  : health?.status === 'degraded'
                    ? 'bg-yellow-100 text-yellow-700'
                    : 'bg-red-100 text-red-700'
              }`}
            >
              {health?.status === 'healthy' ? 'All Systems Operational' : health?.status}
            </span>
          )}
        </div>

        {health && (
          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="rounded-lg border border-gray-200 p-4">
              <div className="flex items-center gap-2">
                <div
                  className={`h-2 w-2 rounded-full ${
                    health.dependencies.mongodb.status === 'connected'
                      ? 'bg-green-500'
                      : 'bg-red-500'
                  }`}
                />
                <span className="text-sm font-medium text-gray-700">MongoDB</span>
              </div>
              <p className="mt-1 text-xs text-gray-500">
                {health.dependencies.mongodb.latencyMs
                  ? `${health.dependencies.mongodb.latencyMs}ms latency`
                  : health.dependencies.mongodb.status}
              </p>
            </div>
            <div className="rounded-lg border border-gray-200 p-4">
              <div className="flex items-center gap-2">
                <div
                  className={`h-2 w-2 rounded-full ${
                    health.dependencies.redis.status === 'connected' ? 'bg-green-500' : 'bg-red-500'
                  }`}
                />
                <span className="text-sm font-medium text-gray-700">Redis</span>
              </div>
              <p className="mt-1 text-xs text-gray-500">
                {health.dependencies.redis.latencyMs
                  ? `${health.dependencies.redis.latencyMs}ms latency`
                  : health.dependencies.redis.status}
              </p>
            </div>
            <div className="rounded-lg border border-gray-200 p-4">
              <div className="flex items-center gap-2">
                <div
                  className={`h-2 w-2 rounded-full ${
                    health.dependencies.s3.status === 'connected' ? 'bg-green-500' : 'bg-red-500'
                  }`}
                />
                <span className="text-sm font-medium text-gray-700">S3 Storage</span>
              </div>
              <p className="mt-1 text-xs text-gray-500">
                {health.dependencies.s3.latencyMs
                  ? `${health.dependencies.s3.latencyMs}ms latency`
                  : health.dependencies.s3.status}
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Stats Grid */}
      <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          icon={Users}
          label="Active Employees"
          value="0"
          change="+0 this week"
          color="blue"
        />
        <StatCard
          icon={CheckSquare}
          label="Tasks in Progress"
          value="0"
          change="0 completed today"
          color="green"
        />
        <StatCard
          icon={AlertCircle}
          label="Pending Approvals"
          value="0"
          change="0 urgent"
          color="yellow"
        />
        <StatCard
          icon={TrendingUp}
          label="Token Usage"
          value="0"
          change="$0.00 today"
          color="purple"
        />
      </div>

      {/* Recent Activity Placeholder */}
      <div className="card">
        <h2 className="text-lg font-semibold text-gray-900">Recent Activity</h2>
        <div className="mt-4 flex flex-col items-center justify-center py-12 text-center">
          <Clock className="h-12 w-12 text-gray-300" />
          <p className="mt-4 text-sm text-gray-500">No recent activity</p>
          <p className="text-xs text-gray-400">Activity will appear here once tasks are created</p>
        </div>
      </div>
    </div>
  );
}

function StatCard({
  icon: Icon,
  label,
  value,
  change,
  color,
}: {
  icon: React.ElementType;
  label: string;
  value: string;
  change: string;
  color: 'blue' | 'green' | 'yellow' | 'purple';
}) {
  const colorClasses = {
    blue: 'bg-blue-100 text-blue-600',
    green: 'bg-green-100 text-green-600',
    yellow: 'bg-yellow-100 text-yellow-600',
    purple: 'bg-purple-100 text-purple-600',
  };

  return (
    <div className="card">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-sm font-medium text-gray-500">{label}</p>
          <p className="mt-2 text-3xl font-bold text-gray-900">{value}</p>
        </div>
        <div className={`rounded-lg p-2 ${colorClasses[color]}`}>
          <Icon className="h-5 w-5" />
        </div>
      </div>
      <p className="mt-2 text-xs text-gray-500">{change}</p>
    </div>
  );
}
