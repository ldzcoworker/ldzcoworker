import { Types } from 'mongoose';
import { delegationFields, parseDelegationHierarchy } from '@ai-coworker/shared/delegation';
import type { DelegationPin, DelegationTree } from '@ai-coworker/shared/delegation';

type Id = Types.ObjectId;
type Row = DelegationTree['roster'][number];

export interface TaskDelegationFields {
  delegationVersion?: 1;
  rootTaskId?: Id;
  parentTaskId?: Id;
  delegationDepth?: number;
  delegatedBySessionId?: Id;
  delegationRequestId?: string;
  issuingGeneration?: number;
  slot?: number;
  waveId?: string;
  targetPin?: Omit<DelegationPin, 'employee'> & { employee: Id };
  tree?: Omit<DelegationTree, 'roster'> & {
    roster: (Omit<Row, 'childTaskId' | 'parentTaskId' | 'ancestors'> & {
      childTaskId: Id;
      parentTaskId: Id;
      ancestors: Id[];
    })[];
  };
}

function bsonId(value: unknown): string {
  if (!(value instanceof Types.ObjectId)) throw new Error('Expected delegation BSON ObjectId');
  return value.toHexString();
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rosterProjection(tree: unknown): unknown {
  if (!object(tree) || !Array.isArray(tree.roster) || tree.roster.length > 20) return tree;
  const roster = tree.roster.map((row: unknown) => {
    if (!object(row) || !Array.isArray(row.ancestors) || row.ancestors.length > 3)
      throw new Error('Invalid delegation ancestry');
    return {
      ...row,
      parentTaskId: bsonId(row.parentTaskId),
      childTaskId: bsonId(row.childTaskId),
      ancestors: row.ancestors.map(bsonId),
    };
  });
  return { ...tree, roster };
}

/** For BSON documents and hydrated Task getters. Ordinary documents need no conversion. */
export function readTaskDelegation(
  task: TaskDelegationFields & {
    _id: unknown;
    assignedEmployeeId?: unknown;
    organizationId: unknown;
    deadlineAt?: unknown;
  }
) {
  const fields = delegationFields.filter((key) => task[key] !== undefined);
  if (!fields.length) return parseDelegationHierarchy({});
  if (!(task.deadlineAt instanceof Date) || !Number.isFinite(task.deadlineAt.getTime()))
    throw new Error('Missing delegation deadline');
  const projection: Record<string, unknown> = Object.fromEntries(fields.map((k) => [k, task[k]]));
  for (const k of ['rootTaskId', 'parentTaskId', 'delegatedBySessionId'] as const) {
    if (k in projection) projection[k] = bsonId(projection[k]);
  }
  if ('tree' in projection) projection.tree = rosterProjection(projection.tree);
  if (object(projection.targetPin))
    projection.targetPin = {
      ...projection.targetPin,
      employee: bsonId(projection.targetPin.employee),
    };
  return parseDelegationHierarchy({
    ...projection,
    _id: bsonId(task._id),
    organizationId: bsonId(task.organizationId),
    assignedEmployeeId: bsonId(task.assignedEmployeeId),
  });
}
