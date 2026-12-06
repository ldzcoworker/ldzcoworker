import { createHash } from 'node:crypto';
import { z } from 'zod';

// These values are decoded wire data. Authentication is a separate operation.
const id = z
  .string()
  .length(24)
  .regex(/^[0-9a-f]{24}$/);
const digest = z
  .string()
  .length(64)
  .regex(/^[0-9a-f]{64}$/);
const integer = z
  .number()
  .int()
  .nonnegative()
  .safe()
  .refine((n) => !Object.is(n, -0));
const positive = z.number().int().positive().safe();
const slot = z
  .number()
  .int()
  .min(0)
  .max(4)
  .refine((n) => !Object.is(n, -0));
const depth = z.number().int().min(1).max(3);
const pin = z
  .object({
    employee: id,
    version: positive,
    schema: z.union([z.literal(1), z.literal(2)]),
    fingerprint: digest,
  })
  .strict();
const face = z
  .object({
    turns: integer,
    providerCalls: integer,
    inputTokens: integer,
    outputTokens: integer,
    totalTokens: integer,
    costMicros: integer,
    toolCalls: integer,
  })
  .strict();
const cursor = z
  .object({
    schema: z.literal(1),
    organizationId: id,
    rootTaskId: id,
    parentTaskId: id,
    sessionId: id,
    committedMessageId: id,
    logicalTurn: integer,
    actionIndex: integer,
  })
  .strict();

export type DelegationCursor = z.infer<typeof cursor>;
export type DelegationPin = z.infer<typeof pin>;

// Inspect descriptors before a schema can read a getter or inherit an authority field.
function checkWireValue(input: unknown, maxNodes: number): void {
  const pending = [input];
  let remaining = maxNodes;
  while (pending.length) {
    const value = pending.pop();
    if (--remaining < 0) throw new Error('Delegation payload too large');
    if (typeof value === 'string' && value.length <= 8192) continue;
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) continue;
    if (!value || typeof value !== 'object') throw new Error('Invalid delegation value');
    const array = Array.isArray(value);
    if (
      array ? value.length > 32 : ![null, Object.prototype].includes(Object.getPrototypeOf(value))
    ) {
      throw new Error('Invalid delegation container');
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length > 33 || (array && keys.length !== value.length + 1))
      throw new Error('Invalid delegation shape');
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (
        typeof key !== 'string' ||
        key.length > 512 ||
        forbiddenKeys.has(key) ||
        (array && !/^(0|[1-9][0-9]*)$/.test(key))
      )
        throw new Error('Invalid delegation property');
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (!d?.enumerable || !('value' in d)) throw new Error('Invalid delegation property');
      pending.push(d.value);
    }
  }
}

function hash(tuple: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(tuple), 'utf8').digest('hex');
}

export function delegationWaveId(value: unknown): string {
  checkWireValue(value, 10);
  const c = cursor.parse(value);
  return hash([
    'delegation-wave-v1',
    c.organizationId,
    c.rootTaskId,
    c.parentTaskId,
    c.sessionId,
    c.committedMessageId,
    c.logicalTurn,
    c.actionIndex,
  ]);
}

export function delegationOperationId(wave: unknown, member: unknown): string {
  return hash(['delegation-child-v1', digest.parse(wave), slot.parse(member)]);
}

function boundedText(limit: number) {
  return z
    .string()
    .min(1)
    .max(limit)
    .refine((s) => Buffer.byteLength(s) <= limit && !/[\p{Cc}\p{Cs}]/u.test(s))
    .transform((s) => s.normalize('NFC'))
    .refine((s) => Buffer.byteLength(s) <= limit);
}

const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);
function contextPairs(input: unknown): [string, string][] {
  if (
    !input ||
    typeof input !== 'object' ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(input))
  ) {
    throw new Error('Invalid delegation context');
  }
  const keys = Reflect.ownKeys(input);
  if (keys.length > 32) throw new Error('Too many delegation context keys');
  const pairs = new Map<string, string>();
  for (const raw of keys) {
    const key = boundedText(512).parse(raw);
    const property = Object.getOwnPropertyDescriptor(input, raw);
    if (
      !property?.enumerable ||
      !('value' in property) ||
      forbiddenKeys.has(key) ||
      pairs.has(key)
    ) {
      throw new Error('Invalid delegation context key');
    }
    const value = boundedText(512).parse(property.value);
    if (/\b[a-z][a-z0-9+.-]*:\/\//i.test(value)) throw new Error('Invalid context reference');
    pairs.set(key, value);
  }
  const entries = [...pairs].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  if (Buffer.byteLength(JSON.stringify(entries)) > 8192)
    throw new Error('Delegation context too large');
  return entries;
}

const member = z
  .object({
    target: id,
    targetPin: pin,
    goal: boundedText(2048),
    context: z.unknown(),
    ceiling: face,
    deadline: z.string().length(24).datetime({ precision: 3 }).optional(),
  })
  .strict();
const request = z.object({ schema: z.literal(1), members: z.unknown() }).strict();
export type DelegationMemberRequest = Omit<z.infer<typeof member>, 'context'> & {
  context: Readonly<Record<string, string>>;
};
export interface DelegationRequest {
  schema: 1;
  members: readonly DelegationMemberRequest[];
}
export function delegationRequestFingerprint(value: unknown): string {
  checkWireValue(value, 320);
  const { members } = request.parse(value);
  if (!Array.isArray(members) || members.length < 1 || members.length > 5)
    throw new Error('Invalid wave size');
  const tuples = Array.from(members, (raw) => {
    const m = member.parse(raw);
    if (m.target !== m.targetPin.employee) throw new Error('Target pin mismatch');
    const v = m.ceiling;
    return [
      m.target,
      [m.targetPin.employee, m.targetPin.version, m.targetPin.schema, m.targetPin.fingerprint],
      m.goal,
      contextPairs(m.context),
      [
        v.turns,
        v.providerCalls,
        v.inputTokens,
        v.outputTokens,
        v.totalTokens,
        v.costMicros,
        v.toolCalls,
      ],
      m.deadline ?? null,
    ];
  });
  return hash(['delegation-request-v1', tuples]);
}

const binding = z.object({ operationId: digest, fingerprint: digest }).strict();
export function verifyDelegationReplay(committed: unknown, replay: unknown): void {
  checkWireValue(committed, 3);
  checkWireValue(replay, 3);
  const a = binding.parse(committed);
  const b = binding.parse(replay);
  if (a.operationId !== b.operationId || a.fingerprint !== b.fingerprint)
    throw new Error('IDENTITY_CONFLICT');
}

const row = z
  .object({
    delegationRequestId: digest,
    childTaskId: id,
    parentTaskId: id,
    ancestors: z.array(id).min(1).max(3),
    depth,
    waveId: digest,
    slot,
    issuingGeneration: positive,
    pinDigest: digest,
    face,
    waitCertificate: digest,
    stage: z.enum(['reserved', 'funded', 'armed', 'terminal', 'closed', 'void']),
  })
  .strict();
const tree = z
  .object({
    version: z.literal(1),
    rev: integer,
    closed: z.boolean(),
    totalIssued: z.number().int().min(0).max(20),
    roster: z.array(row).max(20),
  })
  .strict();
export type DelegationTree = z.infer<typeof tree>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseDelegationTree(rootId: unknown, value: unknown): DelegationTree {
  checkWireValue(value, 640);
  const root = id.parse(rootId);
  if (
    !record(value) ||
    !Array.isArray(value.roster) ||
    value.roster.length > 20 ||
    value.roster.some((r) => !record(r) || !Array.isArray(r.ancestors) || r.ancestors.length > 3)
  ) {
    throw new Error('Invalid roster shape');
  }
  const t = tree.parse(value);
  const byId = new Map(t.roster.map((r) => [r.childTaskId, r]));
  const operations = new Set(t.roster.map((r) => r.delegationRequestId));
  const counts = new Map<string, number>();
  const waves = new Map<
    string,
    { parent: string; generation: number; certificate: string; slots: number[] }
  >();
  if (
    byId.size !== t.totalIssued ||
    t.totalIssued !== t.roster.length ||
    operations.size !== byId.size ||
    byId.has(root) ||
    Buffer.byteLength(JSON.stringify(t)) > 65536
  )
    throw new Error('Invalid roster inventory');
  for (const r of t.roster) {
    const parent = byId.get(r.parentTaskId);
    if (parent && (parent.stage === 'reserved' || parent.stage === 'funded' || parent.stage === 'void')) {
      throw new Error('Invalid roster issuer stage');
    }
    const path =
      r.parentTaskId === root ? [root] : parent && [...parent.ancestors, parent.childTaskId];
    const count = (counts.get(r.parentTaskId) ?? 0) + 1;
    if (
      !path ||
      path.length !== r.depth ||
      r.ancestors.length !== r.depth ||
      path.some((x, i) => x !== r.ancestors[i]) ||
      path.includes(r.childTaskId) ||
      count > 5 ||
      delegationOperationId(r.waveId, r.slot) !== r.delegationRequestId ||
      Buffer.byteLength(JSON.stringify(r)) > 2048
    ) {
      throw new Error('Invalid roster edge');
    }
    counts.set(r.parentTaskId, count);
    const wave = waves.get(r.waveId);
    if (wave) {
      if (
        wave.parent !== r.parentTaskId ||
        wave.generation !== r.issuingGeneration ||
        wave.certificate !== r.waitCertificate
      ) {
        throw new Error('Inconsistent wave provenance');
      }
      wave.slots.push(r.slot);
    } else {
      waves.set(r.waveId, {
        parent: r.parentTaskId,
        generation: r.issuingGeneration,
        certificate: r.waitCertificate,
        slots: [r.slot],
      });
    }
  }
  if (t.rev < waves.size || (t.closed && t.rev === 0)) throw new Error('Invalid roster revision');
  for (const wave of waves.values()) {
    if (wave.slots.some((s) => s >= wave.slots.length)) throw new Error('Missing wave member');
  }
  return t;
}

export const delegationFields = [
  'delegationVersion',
  'rootTaskId',
  'parentTaskId',
  'delegationDepth',
  'delegatedBySessionId',
  'delegationRequestId',
  'issuingGeneration',
  'slot',
  'waveId',
  'targetPin',
  'tree',
] as const;
const common = {
  _id: id,
  organizationId: id,
  assignedEmployeeId: id,
  delegationVersion: z.literal(1),
  rootTaskId: id,
};
const rootShape = z
  .object({ ...common, delegationDepth: z.literal(0), tree: z.unknown() })
  .strict();
const childShape = z
  .object({
    ...common,
    delegationDepth: depth,
    parentTaskId: id,
    delegatedBySessionId: id,
    delegationRequestId: digest,
    issuingGeneration: positive,
    slot,
    waveId: digest,
    targetPin: pin,
  })
  .strict();

export type DelegationHierarchy =
  | { kind: 'legacy' }
  | { kind: 'root'; task: z.infer<typeof rootShape> & { tree: DelegationTree } }
  | { kind: 'child'; task: z.infer<typeof childShape> };

/** Reads reserved own properties from a plain Task projection (JSON ObjectIds). Malformed markers throw. */
export function parseDelegationHierarchy(value: unknown): DelegationHierarchy {
  if (!record(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value)))
    throw new Error('Invalid Task');
  const present = delegationFields.filter((k) => Object.prototype.hasOwnProperty.call(value, k));
  if (present.length === 0) return { kind: 'legacy' };
  const projection = Object.fromEntries(
    [...present, '_id', 'organizationId', 'assignedEmployeeId'].map((k) => {
      const property = Object.getOwnPropertyDescriptor(value, k);
      if (!property?.enumerable || !('value' in property)) throw new Error('Invalid Task field');
      return [k, property.value];
    })
  );
  checkWireValue(projection, 660);
  if (projection.delegationDepth === 0) {
    const r = rootShape.parse(projection);
    if (r._id !== r.rootTaskId) throw new Error('Invalid delegation root');
    return { kind: 'root', task: { ...r, tree: parseDelegationTree(r._id, r.tree) } };
  }
  const c = childShape.parse(projection);
  if (
    c._id === c.rootTaskId ||
    c._id === c.parentTaskId ||
    (c.delegationDepth === 1) !== (c.parentTaskId === c.rootTaskId) ||
    c.targetPin.employee !== c.assignedEmployeeId ||
    delegationOperationId(c.waveId, c.slot) !== c.delegationRequestId
  ) {
    throw new Error('Invalid delegation child');
  }
  return { kind: 'child', task: c };
}
