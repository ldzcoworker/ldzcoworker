# Passive observations and durable fallback

Proposed classification for a single resolved provider invocation. Attribute HTTP status only to the real upstream response for that invocation. Database exceptions with status-like fields, cancellation during fetch and client-side parsing bugs are local/neutral. If provenance cannot be distinguished, drop the health observation. Connection errors measure the tenant/model endpoint path; they cannot establish a global service outage.

| Event | Actual request | Evidence domain | Streak action | Accounting | Durable fallback |
|---|---|---|---|---|---|
| Confirmed parsed success | yes | service | reset | normal | no |
| 429 with validated actual usage | yes | tenant/model pressure | count | actual | conditional |
| 429 without validated usage | yes | tenant/model pressure | count | uncertain | no |
| HTTP 500 | yes | service path | count | uncertain | no |
| HTTP 502 | yes | service path | count | uncertain | no |
| HTTP 503 | yes | service path | count | uncertain | no |
| HTTP 504 | yes | service path | count | uncertain | no |
| Connection refused | attempted, no confirmed receipt | endpoint path | count | uncertain | no |
| Transport timeout | attempted, receipt unknown | endpoint path | count | uncertain | no |
| Ambiguous response loss | attempted, receipt unknown | endpoint path | count | uncertain | no |
| 401 | yes | credential | neutral | normal | no |
| 403 | yes | credential/permission | neutral | normal | no |
| 400 | yes | request | neutral | normal | no |
| Invalid request | local, or yes if remote rejection | request | neutral | by phase | no |
| Unsupported model | local, or yes if remote rejection | model/config | neutral | by phase | no |
| Invalid provider configuration | no | configuration | neutral | none | no |
| Missing credential | no | configuration | neutral | none | no |
| Credential decryption failure | no | configuration | neutral | none | no |
| Model registry storage failure | no | local storage | neutral | none | no |
| Budget exhaustion | no new request | local admission | neutral | none | no |
| Attempt ceiling reached | no new request | local admission | neutral | none | no |
| Tool side-effect restriction | no new request | local admission | neutral | none | no |
| Breaker OPEN rejection | no new request | local admission | neutral | none | no |
| User cancellation | phase-dependent | local control | neutral | by phase | no |
| Worker shutdown | phase-dependent | local control | neutral | by phase | no |
| Deadline exceeded | phase-dependent | local control | neutral | by phase | no |
| Ownership loss | phase-dependent | local control | neutral | by phase | no |
| Malformed provider response | yes, if authenticated transport response | endpoint protocol | count | uncertain | no |

Count increments without reset. Reset clears without increment. Neutral does neither. In HALF_OPEN only a current confirmed owned success closes. All rows permit **only** a bounded sanitized reason in operations telemetry; credential/config diagnoses are tenant-restricted. There is no raw exception, upstream body or credential label.

“None” means the rejection itself creates no reservation or receipt; pre-existing history is retained. “Normal” requires existing settlement with independently validated usage, conservative if unknown. “Uncertain” preserves the existing conservative charge/reconciliation unless actual evidence satisfies the existing accounting contract. “By phase” means no billing artifacts before reserve, release only when the ordinary protocol proves unused and the actor is authorized, otherwise preserve uncertainty and let generation-fenced settlement/recovery decide. The health classifier never writes receipts or outcomes. Conditional 429 additionally requires the exact durable retryable outcome, matching actual receipt, permitted next pinned identity, side-effect safety, deadline, ownership, budget and remaining ordinal. No other row grants advance. The legacy retry classifier and durable v2 eligibility remain distinct.
