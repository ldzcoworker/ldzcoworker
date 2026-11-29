# B.3a architecture audit

## Snapshot and resolver boundary

Employee configuration writes and EmployeeVersion history already have separate roles. In `packages/database/src/agents/agent-versions.ts`, v1 uses CONFIG_KEYS_V1, while v2 appends providerFallback and hashes its normalized enabled flag and ordered provider/model pairs. loadActiveAgentVersion checks the stored fingerprint with the writer's schema. A missing schema selects v1 and an unsupported schema is refused. B.3a leaves these functions and historical documents untouched. The existing fingerprint integration suite covers legacy verification and versioned policy. Candidate order changes the v2 fingerprint.

The EmployeeVersion snapshot is Mongo Mixed. Canonical normalization maps some malformed values to defaults, so a valid hash alone cannot validate the raw policy. The worker employee port loads the intended version (the session pins the revision on adoption), then projects primary providerType and modelName. Its EmployeeSnapshot currently omits the fallback policy and schema version. Consequently the live loop does not yet load a fallback chain. The new selector takes the raw policy of an already verified snapshot, applies the existing strict shared schema and rejects a duplicate primary. An unsigned fallback field on a v1 input is refused. Disabled candidates stay inert. Duplicate pairs and a fourth candidate fail schema validation. A primary-only edit could introduce a collision with previously stored candidates, so selection rechecks the complete policy.

The pinned EmployeeVersion and schema suffice to recover order. B.3b needs to bind policy semantics to a compatible deployment/protocol before changing an already running v1 task's interpretation. Its migration must distinguish old repeated-primary history from new advancing history. B.3a introduces no persisted version. Never rebuild a historical policy from the live Employee.

## Credential and capability evidence

The actual worker port in `apps/worker/src/runtime/ports.ts` queries organizationId, providerType and isActive, selects the encrypted key explicitly and decrypts locally. Its findOne has no sort. The provider schema's compound index is not unique. An application-level duplicate check on create cannot prove uniqueness under concurrency. There is no deterministic tie-breaker to adopt. Before B.3b accepts a candidate, read up to two active matches in the owning organization and require exactly one with usable credentials. Never try another tenant or use decryption failure as a provider outcome.

The worker host calls createProvider with adapter retries disabled. The separate provider registry supports a five-minute TTL and an organization/type/credential-material fingerprint covering key, URL and default model. A cached adapter is insufficient evidence that the current credential remains valid. Resolve each new physical attempt and freeze the selected configuration and exact model for that attempt. Rotation between attempts should be visible. Retain only a nonsecret config ID/revision if audit or skip reconstruction needs it. Never persist a plaintext key or its cache fingerprint. Do not pin a secret for the lifetime of a task.

resolveModelSelection validates the exact provider/model pair against the merged catalog and its status. ModelProfile contains nullable capabilities, input/output modalities, context window and maximum output. Factory construction and registry metadata alone cannot prove a particular endpoint accepts the pending request. For eligibility B.3b must verify chat and the concrete adapter/request shape, required tools, structured output, modalities (including vision), streaming when requested, and input plus reserved output against model limits. Unknown required facts, disabled models, ambiguous credentials or an endpoint/model mismatch give no positive eligibility. Preserve messages, tools and output settings. Never substitute the credential's defaultModel. The selector consumes already verified, tenant-scoped eligibility and never decrypts, probes a network or consumes budget.

## Runtime and recovery boundaries

AgentRuntimeManager resolves one employee/provider and builds one client. AgentLoop's deadline-aware retry owner wraps the physical turn. durable-provider-turn rejects any history entry with a different providerType/modelId from that input. The worker ledger's history projection carries the provider pair and generation but B.3b also needs the scoped lease link for every predecessor. Keep the existing identity hash over organization, task, session, original generation, logical turn and ordinal. The second unique index reserves an ordinal across generations independently of provider.

The API dead-owner inspector checks the original attempt hash, ordinal sequence, coverage, exact lease and receipt, Task marker and active checkpoint. It applies the durable decision per turn, without loading an ordered provider chain or verifying provider transitions. Removing the worker's identity guard alone would therefore leave recovery unable to validate multi-provider history. Runtime and API must use the same pinned interpretation at each committed and open turn. Keep historical reads read-only, the inspecting/blocked Task guard, expired-lease CAS, operator holds and failed → pending → queued continuation. Eligibility must never bypass an unresolved request, uncertain tool receipt, approval, successful uncommitted turn or missing checkpoint.

## Failure evidence on the current pinned path

“Continue” below always requires the durable ordinal, ownership, side-effect, deadline and budget gates. A response establishes a protocol outcome only to the extent the adapter classifies it. Remote work and billing are separate questions.

| Class | Observation and durable outcome | Accounting | Same-provider retry / fallback proposal | Hold or disposition |
|---|---|---|---|---|
| A | Recognized rate-limit rejection with verified reported usage and settled retryable provenance | Exact actual | Eligible / eligible | Continue under chosen policy |
| B | HTTP 429 without usage, retryable classification | Conservative | No / no | Stop for accounting evidence |
| C | 429 with inconsistent token counts, usage rejected | Conservative | No / no | Same hold |
| D | 503 or other 5xx, retry taxonomy alone cannot settle the provider outcome | Conservative, uncertain outcome | No / no | Operator |
| E | Positive local pre-dispatch refusal, such as unavailable configuration | None or proven unused release | No provider-failure retry / no automatic switch from this evidence | Fix admission. Transport exceptions alone do not prove this boundary. |
| F | Connection reset/lost response after possible send | Conservative, outcome unknown | No / no | Operator |
| G | Network timeout after possible send | Conservative, outcome unknown | No / no | Operator |
| H | Classified permanent provider rejection with status | Keep verified charge, conservative without usage | No / no | Terminal |
| I | Local missing/bad credentials or remote 401/403 | No request for local failure, conservative for unmetered remote rejection | No / no | Correct configuration |
| J | Exact model unsupported locally or rejected remotely | None locally, regular rejection accounting remotely | No / no | Correct capability/configuration |
| K | Cancellation or shutdown | None/unused before send when proven, otherwise preserve evidence | No / no | Cancellation or fenced recovery |
| L | Deadline exhausted | Preserve existing receipt/lease | No / no | Deadline terminal |
| M | Budget refused | No new lease | No / no | Budget stop |
| N | Ownership lost | Preserve original lease for authorized recovery | No / no | Old worker stops |
| O | Ledger or accounting acknowledgement missing | Inspect exact reservation, never assume a refund | No / no | Recovery or operator |
| P | Started or uncertain tool effects | Existing provider charges remain | No / no | Reconcile effects and approval authority |

**Policy conflict.** F1's primary 503 → successful fallback and the original timeout-to-fallback design cannot pass under B.2c evidence. For a 429, an independently recorded rejection still needs an actual, exact receipt. An actual charge cannot manufacture a failure. Retain these restrictions. A future exception for unmetered rejections would require verifiable provider evidence tied to the exact attempt, authoritative billing treatment, crash-stable persistence and an explicit policy revision. A status code, estimated charge or absent usage cannot establish those facts.

