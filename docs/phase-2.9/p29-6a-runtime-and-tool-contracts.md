# Runtime action, port, receipts and approvals

**P29-6a · Proposed pending architecture review · 4 December 2026.**

Present delegate_task as a typed model-visible action only on explicitly enabled marked sessions. Intercept it as a structured suspension action inside the native loop after authoritative provider outcome and assistant message persistence. A dedicated durable port validates and commits the parent wait. An ordinary tool handler holding a budget/effect lease cannot await children or safely mint a second independent child receipt. Direct service calls still traverse identical policy/fence checks. Reject mixed delegation and side-effect tool actions within one assistant response in v1; permit a bounded batch as one action. If the model proposes delegation without confirmed durable action history, hold before mutation.

Illustrative TypeScript declarations, for design review only. The wire decoder must enforce the bounds in the schema design. IDs and generations in Trusted are server-derived.

```ts
type Id = string
type V = Readonly<Record<'turns'|'providerCalls'|'inputTokens'|'outputTokens'|
  'totalTokens'|'costMicros'|'toolCalls', number>>
type Member = { target: Id; goal: string; context: Record<string,string>;
  ceiling: V; deadline?: string }
type Request = { schema: 1; members: readonly Member[] }
type Trusted = { org: Id; actor: Id; root: Id; task: Id; session: Id; worker: Id;
  generation: number; pointerVersion: number; message: Id; actionIndex: number }
type Pin = { employee: Id; version: number; fingerprint: string; schema: 1|2 }
type Fault = 'DENIED'|'LIMIT'|'DEADLINE'|'PIN_INVALID'|'FENCE_LOST'|
  'IDENTITY_CONFLICT'|'UNSUPPORTED'|'RECONCILIATION_REQUIRED'|'STORAGE_UNAVAILABLE'
type Wait = { wave: Id; pointer: Id; orderedOps: readonly Id[]; join: 'all' }
type Admission = { tag:'waiting'; wait:Wait } | { tag:'approval'; approval:Id } |
  { tag:'rejected'; reason:Fault }
type ChildCreation = { op:Id; child:Id; pin:Pin; stage:'prepared'|'armed'|'void' }
type ChildResult = { schema:1; op:Id; child:Id; pin:Pin; generation:number;
  status:'completed'|'failed'|'cancelled'; output?:Record<string,string>;
  error?:Fault|'CHILD_FAILED'|'CHILD_CANCELLED'; artifacts:readonly Id[];
  usage:V; uncertain:boolean; completedAt:string; digest:string }
type Resume = { wave:Id; orderedResultDigests:readonly string[]; resumeId:Id }
type Cancellation = { node:Id; reason:'USER_REQUESTED'|'DEADLINE_EXCEEDED'|'SYSTEM' }
type Recovery = { state:'advanced'|'unchanged'|'held'; reason?:Fault }
interface DelegationPort {
  propose(context:Trusted, action:Request):Promise<Admission>
  materialize(org:Id, wave:Id):Promise<readonly ChildCreation[]>
  collect(org:Id, wait:Wait):Promise<Resume|undefined>
  cancel(authenticatedActor:Id, org:Id, request:Cancellation):Promise<Recovery>
  reconcile(org:Id, root:Id, expectedRevision:number):Promise<Recovery>
}
```

**Authority and receipt matrix**

| Event | Authority and replay behavior |
|---|---|
| Proposal, duplicate model action | Activated checkpoint identifies cursor/slots. Match immutable digest; exact replay returns current wait/result. Identical arguments at a new committed cursor create a new operation. |
| Delegation needs human approval | Persist canonical action descriptor and proposed pins in an approval-bound checkpoint. Human approval binds org/task/session/action digest, bounded vector, recipient and purpose. Resume in same session, revalidate before committing wait. Failure/expiry returns normal approval outcome. |
| Grant-to-execution gap | Extend grant protocol with a purpose-specific irreversible redeem CAS on the approval document matching approved, unexpired, exact digest and valid claimant. Persist unique wave-bound redemption. This is the authorization commit. If revoked before redemption, deny child creation. Recheck live policy and stop before arm. Revocation after redemption targets the wave via stop CAS; an armed effect remains subject to uncertainty. No second consumer on crash after redeem. Unused redeemed grants stay spent or explicitly void, never reusable. |
| Control action fee | Per-wave dedup record in issuer budget. Admission/funding owns that charge exactly once. |
| Child creation receipt | Root operation ID and unique child Task bind existence. No generic tool receipt can authorize another child. A UI/tool transcript may project the operation outcome with unique resume/member index. |
| Ordinary child external tool | Existing ToolExecutor controls policy, approval, budget, fenced receipt begin/close, uncertain outcome and replay. A delegation grant carries no external tool grant. |
| Crash after insert before projected tool result | Reload by op/child identity and repair projection from terminal seal or wait. No rerun of create or physical effect. |

For a revoked but not yet materialized wave, arm must read the live approval stop state. Define revocation acknowledgment at the root stop CAS for redeemed waves; retry that CAS from the durable revocation request. The earlier grant read alone cannot promise atomic cross-document revocation. Ship purpose-bound redemption only after approval review.

