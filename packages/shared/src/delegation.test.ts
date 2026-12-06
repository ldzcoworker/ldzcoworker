import { describe, it, expect } from 'vitest';
import {
  delegationWaveId,
  delegationOperationId,
  delegationRequestFingerprint,
  verifyDelegationReplay,
  parseDelegationTree,
  parseDelegationHierarchy,
  type DelegationTree,
} from './delegation.js';

const id = (n: number) => n.toString(16).padStart(24, '0');
const cursor = {
  schema: 1,
  organizationId: id(1),
  rootTaskId: id(2),
  parentTaskId: id(3),
  sessionId: id(4),
  committedMessageId: id(5),
  logicalTurn: 2,
  actionIndex: 0,
};
const wave = delegationWaveId(cursor);
const op = delegationOperationId(wave, 0);
const pin = { employee: id(7), version: 1, schema: 2, fingerprint: 'a'.repeat(64) };
const face = {
  turns: 1,
  providerCalls: 1,
  inputTokens: 1,
  outputTokens: 1,
  totalTokens: 2,
  costMicros: 1,
  toolCalls: 1,
};
const member = {
  target: id(7),
  targetPin: pin,
  goal: 'review',
  context: { a: 'x' },
  ceiling: face,
};
const fingerprint = (m: unknown) => delegationRequestFingerprint({ schema: 1, members: [m] });
const root = {
  _id: id(2),
  rootTaskId: id(2),
  assignedEmployeeId: id(6),
  delegationDepth: 0,
  organizationId: id(1),
  delegationVersion: 1,
  tree: { version: 1, closed: false, rev: 0, totalIssued: 0, roster: [] },
};
const child = {
  _id: id(10),
  organizationId: id(1),
  delegationVersion: 1,
  rootTaskId: id(2),
  parentTaskId: id(2),
  delegationDepth: 1,
  assignedEmployeeId: pin.employee,
  targetPin: pin,
};
const marked = {
  ...child,
  delegatedBySessionId: id(4),
  issuingGeneration: 1,
  delegationRequestId: op,
  waveId: wave,
  slot: 0,
};

function roster(n: number): DelegationTree {
  const rows: DelegationTree['roster'] = [];
  for (let i = 0; i < n; i++) {
    const parent = i < 5 ? undefined : rows[Math.floor((i - 5) / 5)];
    if (parent) parent.stage = 'armed';
    const parentTaskId = parent?.childTaskId ?? root._id;
    const ancestors = parent ? [...parent.ancestors, parentTaskId] : [root._id];
    const waveId = delegationWaveId({ ...cursor, parentTaskId, logicalTurn: i });
    rows.push({
      parentTaskId,
      ancestors,
      depth: ancestors.length,
      waveId,
      slot: 0,
      childTaskId: id(100 + i),
      delegationRequestId: delegationOperationId(waveId, 0),
      face,
      waitCertificate: pin.fingerprint,
      pinDigest: pin.fingerprint,
      issuingGeneration: 1,
      stage: 'void',
    });
  }
  return { version: 1, rev: n, closed: false, totalIssued: n, roster: rows };
}

describe('inert delegation foundation', () => {
  it('matches independent UTF-8 wave, member and immutable request vectors', () => {
    expect(wave).toBe('05e509ac8b296b197c31a964701ededd569ef1476bf95a9de2adcc244bedf5b4');
    expect(op).toBe('c3382c7f10d0cc90297af60cbdc54a77bcf17d60d876ddff1e4c9b12fe00cb2d');
    expect(fingerprint(member)).toBe(
      'b77b756f2705edbfe3a113202d8de137fd7cec0bf3f1182c008d1b28f6930874'
    );
  });
  it('replays the same cursor across generations', () => {
    const attempts = [1, 3].map((generation) => ({ generation, cursor: { ...cursor } }));
    expect(attempts.map((a) => delegationWaveId(a.cursor))).toEqual([wave, wave]);
  });
  it.each([
    'organizationId',
    'rootTaskId',
    'parentTaskId',
    'sessionId',
    'committedMessageId',
    'logicalTurn',
    'actionIndex',
  ])('separates identical requests at a distinct %s', (key) => {
    expect(delegationWaveId({ ...cursor, [key]: key.endsWith('Id') ? id(9) : 7 })).not.toBe(wave);
  });
  it('rejects invalid identifiers, versions, ordinals and unexpected cursor fields', () => {
    for (const input of [
      { schema: 2 },
      { sessionId: '' },
      { rootTaskId: id(1) + '0' },
      { committedMessageId: 'a|b' },
      { actionIndex: 0.1 },
      { actionIndex: -0 },
      { actionIndex: -1 },
      { logicalTurn: 2 ** 53 },
      { toolCallId: 'chosen' },
    ]) {
      expect(() => delegationWaveId({ ...cursor, ...input })).toThrow();
    }
    for (const v of [-1, 5, 1.5, -0, '0']) expect(() => delegationOperationId(wave, v)).toThrow();
    expect(delegationOperationId(wave, 1)).not.toBe(op);
  });
  it('normalizes payload text and UTF-8 key order without delimiter collisions', () => {
    expect(fingerprint({ ...member, context: { b: 'x', a: 'é' } })).toBe(
      fingerprint({ ...member, context: { a: 'e\u0301', b: 'x' } })
    );
    expect(fingerprint({ ...member, context: { 'x|y': 'z' } })).not.toBe(
      fingerprint({ ...member, context: { x: 'y|z' } })
    );
    for (const context of [
      { é: 'a', 'e\u0301': 'b' },
      { x: 'y'.repeat(513) },
      [],
      JSON.parse('{"__proto__":"x"}'),
      Object.fromEntries(Array.from({ length: 32 }, (_, i) => ['k' + i, 'x'.repeat(512)])),
      { ref: 'https://untrusted' },
    ]) {
      expect(() => fingerprint({ ...member, context })).toThrow();
    }
  });
  it('binds order, target pin, ceiling, deadline and goal; conflicting replay fails closed', () => {
    const first = { operationId: op, fingerprint: fingerprint(member) };
    expect(() => verifyDelegationReplay(first, first)).not.toThrow();
    for (const update of [
      { goal: 'another' },
      { targetPin: { ...pin, version: 2 } },
      { deadline: '2026-12-05T01:00:00.000Z' },
      { ceiling: { ...face, totalTokens: 3 } },
    ]) {
      expect(() =>
        verifyDelegationReplay(first, {
          ...first,
          fingerprint: fingerprint({ ...member, ...update }),
        })
      ).toThrow('IDENTITY_CONFLICT');
    }
    const other = { ...member, goal: 'other' };
    const batch = (members: unknown[]) => delegationRequestFingerprint({ schema: 1, members });
    expect(batch([other, member])).not.toBe(batch([member, other]));
    for (const m of [
      { ...member, target: id(8) },
      { ...member, goal: 'a'.repeat(2049) },
      { ...member, extra: true },
      { ...member, ceiling: { ...face, turns: 2 ** 53 } },
    ])
      expect(() => fingerprint(m)).toThrow();
    expect(() => batch(Array(6).fill(member))).toThrow();
  });
  it('distinguishes ordinary, malformed, root and child projections', () => {
    expect(parseDelegationHierarchy({ metadata: { delegationVersion: 1 } }).kind).toBe('legacy');
    expect(parseDelegationHierarchy(root).kind).toBe('root');
    expect(parseDelegationHierarchy(marked).kind).toBe('child');
    for (const bad of [
      { tree: {} },
      ...[null, {}, 2, '1'].map((delegationVersion) => ({ ...root, delegationVersion })),
      { ...root, rootTaskId: id(12) },
      { ...root, parentTaskId: null },
      { ...marked, parentTaskId: marked._id },
      { ...marked, delegationDepth: 2 },
      { ...marked, delegationDepth: 4 },
      { ...marked, assignedEmployeeId: id(11) },
      { ...marked, delegationRequestId: '0'.repeat(64) },
      { ...marked, tree: root.tree },
    ])
      expect(() => parseDelegationHierarchy(bad)).toThrow();
  });
  it('validates maximum lifetime roster including void rows in any row order', () => {
    const t = roster(20);
    t.roster.reverse();
    expect(parseDelegationTree(root._id, JSON.parse(JSON.stringify(t)))).toEqual(t);
    expect(() => parseDelegationTree(root._id, roster(21))).toThrow();
  });
  it('requires contiguous ordered slots with one parent certificate per admitted wave', () => {
    const t = roster(2);
    const first = t.roster[0]!;
    const second = {
      ...t.roster[1]!,
      waveId: first.waveId,
      slot: 1,
      delegationRequestId: delegationOperationId(first.waveId, 1),
    };
    expect(
      parseDelegationTree(root._id, { ...t, rev: 1, roster: [second, first] }).totalIssued
    ).toBe(2);
    for (const patch of [
      { issuingGeneration: 2 },
      { waitCertificate: '1'.repeat(64) },
      { slot: 2, delegationRequestId: delegationOperationId(first.waveId, 2) },
    ]) {
      expect(() =>
        parseDelegationTree(root._id, { ...t, roster: [first, { ...second, ...patch }] })
      ).toThrow();
    }
    expect(() => parseDelegationTree(root._id, { ...t, rev: 0 })).toThrow();
  });
  it('rejects recycled slots, inconsistent ancestry, duplicate identities and malformed state', () => {
    const t = roster(8);
    const a = t.roster[0]!;
    const b = t.roster[5]!;
    for (const patch of [
      { childTaskId: a.childTaskId },
      { parentTaskId: b.childTaskId },
      { parentTaskId: id(99) },
      { ancestors: [id(99)] },
      { delegationRequestId: a.delegationRequestId, waveId: a.waveId },
      { depth: 4 },
      { stage: 'available' },
      { depth: 1, parentTaskId: root._id, ancestors: [root._id] },
      { face: { ...face, costMicros: -1 } },
    ]) {
      const rows = t.roster.map((r) => (r === b ? { ...r, ...patch } : r));
      expect(() => parseDelegationTree(root._id, { ...t, roster: rows })).toThrow();
    }
    for (const patch of [
      { version: 2 },
      { rev: 2 ** 53 },
      { totalIssued: 7 },
      { rev: -1 },
      { unknown: true },
    ])
      expect(() => parseDelegationTree(root._id, { ...t, ...patch })).toThrow();
  });
  it('rejects descendants of a parent that never armed', () => {
    for (const stage of ['reserved', 'funded', 'void'] as const) {
      const tree = roster(6);
      tree.roster[0]!.stage = stage;
      expect(() => parseDelegationTree(root._id, tree)).toThrow();
    }
  });
});
