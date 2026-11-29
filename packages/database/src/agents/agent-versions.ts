import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { resolveAgentProfile } from '@ai-coworker/shared';
import { EmployeeModel } from '../models/employee.model.js';
import { EmployeeVersionModel } from '../models/employee-version.model.js';

export type EmployeeVersionChangeType =
  | 'create'
  | 'update'
  | 'status'
  | 'backfill'
  | 'rollback'
  | 'publish';
/** Snapshot VALIDITY — deliberately distinct from the agent lifecycle (`Employee.status`). */
export type AgentSnapshotStatus = 'active' | 'pending' | 'unavailable';
export type AgentSnapshotSource = 'write' | 'reconstructed_current' | 'unavailable' | 'rollback';

export interface EmployeeVersionSnapshot {
  version: number;
  snapshot: Record<string, unknown> | null;
  snapshotStatus: AgentSnapshotStatus;
  source: AgentSnapshotSource;
  sourceVersion?: number;
  fingerprint: string;
  createdAt: Date;
  changeType: EmployeeVersionChangeType;
  createdBy?: string;
}

function oid(value: string): mongoose.Types.ObjectId | null {
  if (!mongoose.Types.ObjectId.isValid(value)) return null;
  return new mongoose.Types.ObjectId(value);
}

/**
 * Execution-relevant configuration keys in a fixed order. `status`,
 * `publishedAt` and other lifecycle fields are deliberately EXCLUDED: they are
 * not execution configuration and must not create semantic drift in snapshots.
 */
export const CONFIG_KEYS_V1 = [
  'name',
  'description',
  'systemPrompt',
  'instructions',
  'providerType',
  'modelName',
  'temperature',
  'maxTokens',
  'allowedTools',
  'memoryScopes',
  'maxSteps',
  'timeoutSeconds',
  'maxCostUsd',
  'agentType',
  'role',
  'capabilities',
  'delegationPolicy',
  'toolPolicy',
  'budgets',
  'defaultModel',
] as const;

/** v2 adds the provider fallback policy to the canonical configuration. */
export const CONFIG_KEYS = [...CONFIG_KEYS_V1, 'providerFallback'] as const;

/** Current canonicalization schema version written for NEW snapshots. */
export const FINGERPRINT_SCHEMA_VERSION = 2;

export interface ProviderFallbackCandidate {
  providerType: string;
  modelId: string;
}

export interface ProviderFallbackPolicy {
  enabled: boolean;
  candidates: ProviderFallbackCandidate[];
}

/**
 * Deterministic normalization of the fallback policy.
 *
 * Ordering is significant: the candidate array is the priority chain, so a
 * reordering intentionally produces a different fingerprint. Unknown/absent
 * policy is normalized to the disabled default rather than to `null`, so the
 * canonical shape is explicit and stable.
 */
export function normalizeProviderFallback(raw: unknown): ProviderFallbackPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { enabled: false, candidates: [] };
  }
  const value = raw as { enabled?: unknown; candidates?: unknown };
  const candidates = Array.isArray(value.candidates)
    ? value.candidates.map((candidate) => {
        const entry = (candidate ?? {}) as { providerType?: unknown; modelId?: unknown };
        return {
          providerType: typeof entry.providerType === 'string' ? entry.providerType.trim() : '',
          modelId: typeof entry.modelId === 'string' ? entry.modelId.trim() : '',
        };
      })
    : [];
  return { enabled: value.enabled === true, candidates };
}

type EmployeeLike =
  | { _id: unknown; organizationId: unknown; version: number }
  | Record<string, unknown>;

/** Accept a Mongoose document or a plain object. */
function toPlain(employee: EmployeeLike): Record<string, unknown> {
  const maybe = employee as { toObject?: () => Record<string, unknown> };
  return typeof maybe.toObject === 'function'
    ? maybe.toObject()
    : (employee as Record<string, unknown>);
}

/**
 * Canonical, deterministic serialization of the execution-relevant config.
 *
 * v1 is byte-for-byte identical to the original implementation (`CONFIG_KEYS_V1`
 * order, `undefined -> null`). v2 appends the normalized fallback policy. A
 * snapshot MUST be verified with the schema version it was written with; never
 * re-canonicalize a v1 snapshot as v2 before checking its fingerprint.
 */
export function canonicalAgentConfig(
  employee: Record<string, unknown>,
  schemaVersion: 1 | 2 = FINGERPRINT_SCHEMA_VERSION
): Record<string, unknown> {
  const canonical: Record<string, unknown> = {};
  const keys = schemaVersion === 1 ? CONFIG_KEYS_V1 : CONFIG_KEYS;
  for (const key of keys) {
    if (schemaVersion === 2 && key === 'providerFallback') {
      canonical.providerFallback = normalizeProviderFallback(employee.providerFallback);
      continue;
    }
    const value = employee[key];
    canonical[key] = value === undefined ? null : value;
  }
  return canonical;
}

/** Stable fingerprint of a canonical configuration. */
export function fingerprintConfig(canonical: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** Fingerprint of a configuration for an explicit canonicalization version. */
export function fingerprintAgentConfigFor(
  employee: Record<string, unknown>,
  schemaVersion: 1 | 2
): string {
  return fingerprintConfig(canonicalAgentConfig(employee, schemaVersion));
}

/** Fingerprint of the configuration currently stored in a document (v2). */
export function fingerprintAgentConfig(employee: Record<string, unknown>): string {
  return fingerprintAgentConfigFor(employee, FINGERPRINT_SCHEMA_VERSION);
}

/** Self-contained snapshot payload: canonical config + resolved profile. */
export function buildEmployeeSnapshot(employee: unknown): Record<string, unknown> {
  const plain = toPlain(employee as EmployeeLike);
  const canonical = canonicalAgentConfig(plain);
  return {
    ...canonical,
    version: plain.version,
    resolved: resolveAgentProfile(canonical as never),
  };
}

/**
 * Persist the immutable snapshot for the employee's CURRENT version.
 *
 * `$setOnInsert` only: an existing snapshot is never modified (INV-03). Callers
 * must pass the document returned by the CAS that produced this version, so the
 * version and the configuration always belong to the same revision (INV-02).
 */
export async function snapshotEmployeeVersion(input: {
  employee: unknown;
  changeType: EmployeeVersionChangeType;
  createdBy?: string;
  source?: AgentSnapshotSource;
  sourceVersion?: number;
}): Promise<{ version: number; created: boolean; fingerprint: string }> {
  const plain = toPlain(input.employee as EmployeeLike);
  const employeeId = oid(String(plain._id));
  const organizationId = oid(String(plain.organizationId));
  const fingerprint = fingerprintAgentConfig(plain);
  if (!employeeId || !organizationId) {
    return { version: Number(plain.version), created: false, fingerprint };
  }

  const result = await EmployeeVersionModel.updateOne(
    { organizationId, employeeId, version: plain.version },
    {
      $setOnInsert: {
        organizationId,
        employeeId,
        version: plain.version,
        snapshot: buildEmployeeSnapshot(plain),
        fingerprint,
        fingerprintSchemaVersion: FINGERPRINT_SCHEMA_VERSION,
        snapshotStatus: 'active',
        source: input.source ?? 'write',
        ...(input.sourceVersion !== undefined ? { sourceVersion: input.sourceVersion } : {}),
        changeType: input.changeType,
        ...(input.createdBy ? { createdBy: oid(input.createdBy) } : {}),
      },
    },
    { upsert: true }
  );

  return {
    version: Number(plain.version),
    created: (result.upsertedCount ?? 0) > 0,
    fingerprint,
  };
}

/**
 * Load the snapshot that authorises execution of `version`.
 *
 * Returns null unless the record exists, `snapshotStatus === 'active'`, carries a
 * configuration, and the stored configuration hashes to the stored fingerprint
 * (a corrupted or mismatched snapshot must never authorise a run).
 */
export async function loadActiveAgentVersion(input: {
  employeeId: string;
  organizationId: string;
  version: number;
}): Promise<{
  version: number;
  snapshot: Record<string, unknown>;
  fingerprint: string;
  fingerprintSchemaVersion: 1 | 2;
} | null> {
  const employeeId = oid(input.employeeId);
  const organizationId = oid(input.organizationId);
  if (!employeeId || !organizationId) return null;

  const doc = await EmployeeVersionModel.findOne({
    organizationId,
    employeeId,
    version: input.version,
    snapshotStatus: 'active',
  }).lean();
  if (!doc) return null;
  const stored = doc.snapshot as Record<string, unknown> | null;
  if (!stored) return null;

  // Verify with the version the snapshot was WRITTEN with. Legacy snapshots have
  // no schema version and are v1; an unknown future version fails closed.
  const rawSchemaVersion = (doc as { fingerprintSchemaVersion?: number }).fingerprintSchemaVersion;
  const schemaVersion = rawSchemaVersion ?? 1;
  if (schemaVersion !== 1 && schemaVersion !== 2) return null;

  const expected = fingerprintConfig(canonicalAgentConfig(stored, schemaVersion));
  if (expected !== doc.fingerprint) return null;

  return {
    version: doc.version,
    snapshot: stored,
    fingerprint: doc.fingerprint,
    fingerprintSchemaVersion: schemaVersion,
  };
}

/**
 * Repair a version that has no snapshot WITHOUT fabricating history.
 *
 * Revision identity is proven, not assumed: the snapshot is rebuilt only when a
 * single atomic employee read carries the SAME version and a `configFingerprint`
 * matching its own configuration. A concurrent writer that advanced the employee
 * to N+1 therefore cannot make us label its configuration as N.
 *
 * Otherwise the configuration is unrecoverable and an `unavailable` tombstone is
 * recorded, so history states the truth and execution refuses that version.
 */
export async function repairAgentVersionGap(input: {
  employeeId: string;
  organizationId: string;
  version: number;
  createdBy?: string;
}): Promise<{ snapshotStatus: AgentSnapshotStatus; source: AgentSnapshotSource; created: boolean } | null> {
  const employeeId = oid(input.employeeId);
  const organizationId = oid(input.organizationId);
  if (!employeeId || !organizationId) return null;

  const employee = await EmployeeModel.findOne({ _id: employeeId, organizationId }).lean();
  if (!employee) return null;

  // Identity is proven by the atomic version match. When the document carries a
  // fingerprint (all revisions written since P29-4.2) it must also match, which
  // additionally rejects a corrupted document. Documents written before the
  // fingerprint existed are still bootstrapped safely: a single atomic read that
  // reports `version === N` IS the configuration of revision N.
  const storedFingerprint =
    typeof employee.configFingerprint === 'string' ? employee.configFingerprint : null;
  const plainEmployee = employee as Record<string, unknown>;
  // A legacy (pre-versioning) employee carries a v1 fingerprint; a current one
  // carries v2. Either proves the revision identity; the newly written snapshot is
  // always canonicalized with the current schema version.
  const fingerprintMatches =
    storedFingerprint !== null &&
    storedFingerprint.length > 0 &&
    (storedFingerprint === fingerprintAgentConfigFor(plainEmployee, 1) ||
      storedFingerprint === fingerprintAgentConfigFor(plainEmployee, 2));
  const identityProven = employee.version === input.version && (storedFingerprint === null || fingerprintMatches);

  if (identityProven) {
    const written = await snapshotEmployeeVersion({
      employee: employee as never,
      changeType: 'backfill',
      source: 'reconstructed_current',
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
    });
    return { snapshotStatus: 'active', source: 'reconstructed_current', created: written.created };
  }

  await EmployeeVersionModel.updateOne(
    { organizationId, employeeId, version: input.version },
    {
      $setOnInsert: {
        organizationId,
        employeeId,
        version: input.version,
        snapshot: null,
        fingerprint: 'unavailable',
        snapshotStatus: 'unavailable',
        source: 'unavailable',
        changeType: 'backfill',
      },
    },
    { upsert: true }
  );
  return { snapshotStatus: 'unavailable', source: 'unavailable', created: false };
}

/**
 * Ensure the current version of an employee has an authoritative snapshot.
 * Idempotent and crash-safe: an existing record of any status is respected and
 * never overwritten; a missing one is repaired via `repairAgentVersionGap`.
 */
export async function ensureEmployeeVersionSnapshot(input: {
  employeeId: string;
  organizationId: string;
  changeType?: EmployeeVersionChangeType;
  createdBy?: string;
}): Promise<{ version: number; created: boolean; snapshotStatus: AgentSnapshotStatus } | null> {
  const employeeId = oid(input.employeeId);
  const organizationId = oid(input.organizationId);
  if (!employeeId || !organizationId) return null;

  const employee = await EmployeeModel.findOne({ _id: employeeId, organizationId }).lean();
  if (!employee) return null;

  const existing = await EmployeeVersionModel.findOne({
    organizationId,
    employeeId,
    version: employee.version,
  })
    .select('snapshotStatus')
    .lean();
  if (existing) {
    return {
      version: employee.version,
      created: false,
      snapshotStatus: existing.snapshotStatus as AgentSnapshotStatus,
    };
  }

  const repaired = await repairAgentVersionGap({
    employeeId: input.employeeId,
    organizationId: input.organizationId,
    version: employee.version,
    ...(input.createdBy ? { createdBy: input.createdBy } : {}),
  });
  if (!repaired) return null;
  return {
    version: employee.version,
    created: repaired.created,
    snapshotStatus: repaired.snapshotStatus,
  };
}

export async function listEmployeeVersions(input: {
  employeeId: string;
  organizationId: string;
  limit?: number;
}): Promise<EmployeeVersionSnapshot[]> {
  const employeeId = oid(input.employeeId);
  const organizationId = oid(input.organizationId);
  if (!employeeId || !organizationId) return [];

  const docs = await EmployeeVersionModel.find({ organizationId, employeeId })
    .sort({ version: -1 })
    .limit(Math.min(Math.max(input.limit ?? 50, 1), 200))
    .lean();

  return docs.map((doc) => ({
    version: doc.version,
    snapshot: doc.snapshot,
    snapshotStatus: doc.snapshotStatus as AgentSnapshotStatus,
    source: doc.source as AgentSnapshotSource,
    ...(doc.sourceVersion !== undefined ? { sourceVersion: doc.sourceVersion } : {}),
    fingerprint: doc.fingerprint,
    createdAt: doc.createdAt,
    changeType: doc.changeType,
    ...(doc.createdBy ? { createdBy: doc.createdBy.toString() } : {}),
  }));
}

export async function getEmployeeVersion(input: {
  employeeId: string;
  organizationId: string;
  version: number;
}): Promise<EmployeeVersionSnapshot | null> {
  const employeeId = oid(input.employeeId);
  const organizationId = oid(input.organizationId);
  if (!employeeId || !organizationId) return null;

  const doc = await EmployeeVersionModel.findOne({
    organizationId,
    employeeId,
    version: input.version,
  }).lean();
  if (!doc) return null;

  return {
    version: doc.version,
    snapshot: doc.snapshot,
    snapshotStatus: doc.snapshotStatus as AgentSnapshotStatus,
    source: doc.source as AgentSnapshotSource,
    ...(doc.sourceVersion !== undefined ? { sourceVersion: doc.sourceVersion } : {}),
    fingerprint: doc.fingerprint,
    createdAt: doc.createdAt,
    changeType: doc.changeType,
    ...(doc.createdBy ? { createdBy: doc.createdBy.toString() } : {}),
  };
}

/**
 * Backfill one snapshot per agent for its CURRENT version, honestly labelled.
 * Older configurations are never invented; concurrent callers are safe via the
 * unique index plus `$setOnInsert`.
 */
export async function backfillEmployeeVersions(input: { limit?: number } = {}): Promise<{
  scanned: number;
  created: number;
  reconstructed: number;
  unavailable: number;
}> {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 1000);
  const employees = await EmployeeModel.find({}).sort({ _id: 1 }).limit(limit).lean();

  let created = 0;
  let reconstructed = 0;
  let unavailable = 0;
  for (const employee of employees) {
    const result = await ensureEmployeeVersionSnapshot({
      employeeId: String(employee._id),
      organizationId: String(employee.organizationId),
      changeType: 'backfill',
    });
    if (result?.created) {
      created += 1;
      reconstructed += 1;
    } else if (result?.snapshotStatus === 'unavailable') {
      unavailable += 1;
    }
  }

  return { scanned: employees.length, created, reconstructed, unavailable };
}
