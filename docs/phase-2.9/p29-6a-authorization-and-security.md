# Permission decisions and threat model

**P29-6a · Proposed pending architecture review · 4 December 2026.**

Derive the actor from the authenticated root creation and the current worker fence. Resolve a purpose-limited delegation principal (org, initiating user/service, parent Task/session and immutable policy envelope). Recheck membership and task access on every admission, claim, effect and read. A role name in an employee profile only describes a configured employee. It cannot confer administrator rights.

| Decision | Required evidence | Denial |
|---|---|---|
| May this parent delegate? | Marked tree, running fenced owner or already committed wave, live membership, active issuing Employee, both pinned and live enabled policy, delegation capability, applicable org enablement. Supervisor role if required by organization. | Fail closed on missing, legacy default, unknown or revoked data. |
| May it select this target? | Same org, active/published version, explicit target ACL, allowedAgentTypes, no self/ancestor cycle, caps and deadline. An empty target allowlist denies. | Use a non-enumerating denial for absent/foreign/unavailable target. |
| Which capabilities pass? | Intersect inherited envelope, parent pinned and current permissions, target verified snapshot and live restrictions, organizational policy, installed/registered versioned tools, initiating principal's scoped entitlements. Union denylists and approval requirements; use lowest risk ceiling, intersect domains/data/credential scopes. | Unsupported intersection, unknown installation/grant or empty required capability denies. Privileged target cannot broaden grants. |
| Credentials and artifacts | Bind references to tenant, action and permitted resource purpose. Resolve live through normal authorized ports. Limit target provider/model/config and tool credential scopes explicitly. | A target with broader store credentials cannot act with them. Deny if credentials cannot be scoped or authority proved. |
| Approval | Validate required grant purpose, actor, scope, operation digest, expiry and unconsumed state. External child tool actions get their own policy evaluation and grants. | No approval inheritance or use of delegate as a proxy for a prohibited action. |
| Result read | Fetch by tenant, parent relationship and authorized principal; enforce field/asset allowlist and current access. | Sanitize or deny. Supply child content as untrusted data. |

Select the target's active explicitly published revision under org and Employee ID. Require a usable immutable snapshot verified by loadActiveAgentVersion. Prefer fail closed if publishedVersion and live version differ until product review defines continued service of an older published snapshot. Capture version, fingerprint and schema version in the wait atomically; verify immutable bytes at child bootstrap/claim/restart. Concurrent edits do not silently repin. Parent configuration is likewise pinned for deterministic continuation. Live parent/child policy narrowing, paused/archived/deleted employees, lost user membership and disabled installations revoke future effects. At claim a revoked target terminates with a scoped denial. During execution request stop, reject new effects and reconcile in-flight uncertainty. New broader policy never expands an already-issued envelope. Provider credential rotation follows current trusted resolution and existing immutable in-flight adapter binding. Never store raw credentials, hidden prompts or parent transcripts in context.

| Threat / boundary | Existing foundation | Missing control proposed | Residual / planned check |
|---|---|---|---|
| Foreign task or target / tenant | Org-scoped Data ports | Validate each edge and principal before lookup/insert | Non-enumerating denied read/write, D08 |
| Privileged specialist / role | Profile and membership | Conjunctive scoped envelope | Old actor revocation window, D09/D34 |
| Broader tools or installations / executor | ToolPolicyPort and registry | Check inherited deny/allow/risk plus actual installation immediately before invoke | Installation drift, D09/D37 |
| Credential leakage / resolver | Encrypted provider config | Pass references only, require scoped credentials and model entitlement | Remote provider sees authorized content, D09/D44 |
| Instructions embedded in results / prompt | Typed messages | Bounded data channel and separate tool authorization | Model can misinterpret content, D44 |
| Overspend / budget | Task lease CAS | Escrow and enforceable worst-case reservation | Provider-bound premise, D03/D39/D43 |
| Recursion and cycles / model-selected target | Employee identity | Check full ≤3 path and absolute depth | Colluding distinct roles still bounded, D05/D41 |
| Fan-out and queue flooding / tree | Queue dedup | Root CAS on lifetime quotas plus request/wave/page rates | Multiple roots require tenant rate limits, D04/D06/D07 |
| Duplicate child / recovery | Unique Task ID | Stable cursor, insert-only child identity and strict digest comparison | Collision/inconsistent storage holds, D01/D02/D42 |
| Stale writer / worker | Task generation and effect lease | Fence wait/terminal writes, repairs require immutable intent and version | Remote check-to-effect interval, D25/D26 |
| Unauthorized result or cancel / API | Tenant membership and role checks | Parent/root authorization, service role and subtree stop CAS | Revocation propagation delay, D08/D36/D45 |
| Approval bypass / delegation | Claimable grants and executor | Per-purpose exact grant for delegation and independent child tool approvals | In-flight authorization can already have been exercised, D37/D46 |
| Large/secret results / storage | S3 primitives | Strict JSON whitelist, byte caps, redaction and verified tenant artifact metadata | Unsupported data blocked, D35/D44 |
| Artifact link reuse / object store | Authenticated API, scoped entity access | Reauthorize each download, verify ownership/digest, short expiry | Already-issued bearer URL lifetime, D36 |
| Unsafe old worker / queue | Current v2 deployment restrictions | Capability-proof rollout of all consumers, producers and recovery | Uninventoried old process blocks enablement, D38 |

A mutable authorization read and an external POST cannot be indivisible. Stop new work at the first authoritative revocation check. If the product requires revocation literally simultaneous with remote effects, restrict the operation to a downstream service that can enforce a revocable scoped token at commit.


### Proposed source of deployment policy

Use an optional, administrator-managed, versioned organization delegation policy, absent by default. It contains a bounded allowlist of parent/target Employee-ID pairs and permitted tool, domain, data, artifact and credential scopes, plus depth/direct/root limits. Propose ≤64 grants and ≤16 KiB of validated policy per organization for the first release. Read it tenant-scoped alongside existing membership and OrgToolConfig. Policy changes increment a revision in the same org document. Save the approved intersection and revision, then intersect with fresh policy on use. Explicit revocation must dominate future calls; an older valid revision cannot elevate scope. A target type such as “researcher” is an additional constraint, never a substitute for an ID grant. Version 1 can omit credentialed effects for which downstream tools cannot enforce scoped access. Approve the actor/role that may maintain this policy before exposing a configuration write surface.
