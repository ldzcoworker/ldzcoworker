# B.3b native integration evidence

The native Node runner imports worker, library and API JavaScript through their compiled entry points. The primary HTTP fixture and two independently bound candidate servers listen on loopback. Each case checks the actual HTTP counts and reads the persisted task, session, provider attempts and single budget document. Only the controlled v2 composition receives the fallback protocol. The endpoints return fixture responses with known usage.

## Coverage

| Requirement | Native evidence |
|---|---|
| A1–A8 | Six immutable execution variants plus repeated, skipped and legacy transition cases. Snapshot projection, validation of the raw policy, live edits, v1 compatibility and protocol refusal. |
| A9–A17 | Eleven admission variants cover unique/missing/ambiguous/foreign config, rotation, decryption/storage failure, exact model, tools, token limits and endpoint refusal. |
| A18–A27 | Twelve persisted recovery variants authenticate original identities, scope, receipt cardinality and transition order. The API sweeper preserves history and never sends a POST. Gate A's 29 cases overlap these requirements. |
| F1, F1-N, F2, F3 | Metered 429 then success, 503, missing/malformed 429 usage, mismatched receipt, uncertain timeout, permanent 403. |
| F4–F6 | First candidate missing/ambiguous/unusable, missing persisted capability metadata, durable running tool receipt inserted during resolution, insufficient selected-model cost budget. |
| F7–F9 | Absolute deadline expires during second resolution. Cancellation during primary request, candidate resolution and a real Retry-After wait. Ownership replaced before reservation, after intent and after dispatch CAS. |
| F10–F12 | C6/C7 replacement worker ignores a live policy edit, continues the pinned order and creates its own lease. C10 carries ordinal 3 across takeover. A separate credential and endpoint rotation case verifies the header in memory. |
| B1–B5 | Three providers succeed or exhaust the ceiling. A fourth configured identity is unreachable. Disabled fallback repeats primary, empty enabled chain stops after primary. |
| B6–B9 | Repeat the identical begin, lose the CAS acknowledgement, fail intent persistence, refuse budget settlement, lose outcome write. Include actual candidate accounting with a still-dispatched row. |
| B10–B16 | C8/C9 recovery holds, incompatible/unknown protocols, default host, runtime/API invalid transition, valid/corrupt committed tool turn, cross-generation ceiling, history and credential storage failures. |

## Recovery boundaries

C6 pauses before the read for attempt two. C7 pauses after structural proposal on entry to resolution. C8 pauses before the candidate's budget settlement, after its HTTP response. The API reconciles the exact expired lease conservatively and leaves provider history unchanged. C9 pauses at message append with a settled success and no activated checkpoint. C10 releases a stale worker after generation 2 finishes using the remaining ordinals. These are deterministic persisted-state and replacement-worker tests. Process termination in the multi-provider path remains a separate B.3c gate.

## Physical observations

The following rows come from the final native test run. POST counts are ordered by physical endpoint (primary, Qwen fixture, OpenAI fixture). During the rotation case the third endpoint serves the pinned Qwen identity. The full per-case attempt IDs, original generations, ordinal, model, reservation IDs, receipt dispositions, charged dimensions and checkpoint/result authority are in the checkpoint's `evidence/final-wiring.log`, one `B3B_EVIDENCE` record per case.

| Case | POSTs | Task | Generation / committed step | Accounting |
|---|---|---|---|---|
| F1 metered primary rejection advances to exact candidate | 1/1/0 | completed | 1 / 1 | actual, actual |
| F1-N/F2/F3 unavailable | 1/0/0 | failed | 1 / — | conservative |
| F1-N/F2/F3 unknown429 | 1/0/0 | failed | 1 / — | conservative |
| F1-N/F2/F3 invalid429 | 1/0/0 | failed | 1 / — | conservative |
| F1-N/F2/F3 forbidden | 1/0/0 | failed | 1 / — | conservative |
| B1-B5 three success | 1/1/1 | completed | 1 / 1 | actual, actual, actual |
| B1-B5 ceiling | 1/1/1 | failed | 1 / — | actual, actual, actual |
| B1-B5 disabled | 2/0/0 | completed | 1 / 1 | actual, actual |
| B1-B5 empty | 1/0/0 | failed | 1 / — | actual |
| dispatch safety missing | 1/0/0 | failed | 1 / — | actual |
| dispatch safety ambiguous | 1/0/0 | failed | 1 / — | actual |
| dispatch safety unusable | 1/0/0 | failed | 1 / — | actual |
| dispatch safety missing capability metadata | 1/0/0 | failed | 1 / — | actual |
| dispatch safety mismatched receipt | 1/0/0 | failed | 1 / — | actual |
| dispatch safety side effect | 1/0/0 | failed | 1 / — | actual |
| dispatch safety cost limit | 1/0/0 | failed | 1 / — | actual |
| dispatch safety deadline | 1/0/0 | failed | 1 / — | actual |
| dispatch safety cancel request | 1/0/0 | cancelled | 1 / — | — |
| dispatch safety cancel resolution | 1/0/0 | cancelled | 1 / — | actual |
| dispatch safety cancel backoff | 1/0/0 | cancelled | 1 / — | actual |
| dispatch safety owner resolution | 1/0/0 | running | 2 / — | actual |
| dispatch safety owner intent | 1/0/0 | running | 2 / — | actual |
| dispatch safety owner dispatch | 1/0/0 | running | 2 / — | actual |
| dispatch safety duplicate intent | 0/0/0 | failed | 1 / — | — |
| dispatch safety ambiguous dispatch acknowledgement | 0/0/0 | failed | 1 / — | — |
| dispatch safety intent write error | 0/0/0 | failed | 1 / — | — |
| dispatch safety settlement error | 1/0/0 | failed | 1 / — | — |
| dispatch safety outcome write error | 1/0/0 | failed | 1 / — | actual |
| dispatch safety history unavailable | 1/0/0 | failed | 1 / — | actual |
| dispatch safety credential unavailable | 1/0/0 | failed | 1 / — | actual |
| dispatch safety default host | 0/0/0 | failed | 1 / — | — |
| dispatch safety unknown protocol | 0/0/0 | failed | 1 / — | — |
| deterministic C6 | 1/1/0 | completed | 2 / 1 | actual, actual |
| deterministic C7 | 1/1/0 | completed | 2 / 1 | actual, actual |
| deterministic C8 | 1/1/0 | failed | 1 / — | actual, conservative |
| deterministic C9 | 1/1/0 | failed | 1 / — | actual, actual |
| deterministic C10 | 1/1/1 | failed | 2 / — | actual, actual, actual |
| deterministic actual without outcome | 1/1/0 | failed | 1 / — | actual, actual |
| deterministic invalid transition recovery | 1/0/0 | failed | 1 / — | actual |
| B14 worker rejects an authenticated but impossible transition | 1/0/0 | failed | 1 / — | actual |
| F12 candidate uses the rotated tenant endpoint and key | 1/0/1 | completed | 1 / 1 | actual, actual |
| F1-N uncertain in-flight timeout prevents fallback | 1/0/0 | failed | 1 / — | conservative |
| authenticated committed tool turn valid | 2/0/0 | completed | 1 / 2 | actual, actual, actual |
| authenticated committed tool turn corrupt | 1/0/0 | failed | 1 / 1 | actual, actual |

### F1 reconciliation

| Ordinal | Model | Attempt ID | Lease ID | Actual cost (micro-USD) |
|---|---|---|---|---|
| 1 | deepseek-chat | b59c4978f99471d42beba13b1d85b9d862e3abc18324be98 | turn:6b07bc9c60ba94bf505e8af2:1:88c3a3cf-735f | 3 |
| 2 | qwen-max | 3e580277cfcea5c167801c104d3e51bfae74d6c1908a0c6c | turn:6b07bc9c60ba94bf505e8af2:1:4e1798ba-3096 | 12 |

Checkpoint `6b07bc9d60ba94bf505e8b7c` activated generation 1, step 1. The recorded task output was `candidate result`. The authoritative budget consumed 2 provider calls, 10 tokens and 15 micro-USD.
