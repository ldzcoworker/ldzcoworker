# H30 on the final compiled worker

Each independent Node run created a fresh worker, disposable standalone database, revision bindings and loopback endpoint. Three actual 503 POSTs opened the primary. A fixture-controlled monotonic clock advanced from 0 to 30,000 ms at trial grant and to 95,000 ms while held. The final three logs are `h30-rerun4.log`, `h30-rerun5.log` and `h30-rerun6.log`. Each contains H30_DURABLE snapshots, admission events, native fetch totals and complete POST counts. All four schedules passed in every run.

| Schedule | Held boundary | Original native fetch / complete POST delta | Competitor | Original outcome |
|---|---|---|---|---|
| A | Budget reserve after grant | 0/0 while held, 1/1 after release | TRIAL_OCCUPIED before reserve | Task completed, expired health evidence discarded |
| B | Selected adapter callback before invoking the R2-guarded adapter | 0/0 throughout | TRIAL_OCCUPIED after runtime cancellation | Task failed promptly, no entry, original send abandoned after release |
| C | Actual Response.json continuation after the endpoint read the POST and the client parsed its body | 1/1 throughout the hold and release | TRIAL_OCCUPIED after runtime cancellation | Task failed promptly, actual continuation finalized and evidence discarded |
| Fetch-entry window | Clock expires between native fetch return and entered callback | 1/1 | TRIAL_OCCUPIED | Expired grant still tracked its actual transport, Task completed |

For all schedules a subsequent legal invocation completed. The body hold in C is client-side. A busy remote endpoint alone would not establish client occupancy. Each competitor asserted identical pre/post counts for reserve, intent, dispatch, native fetch and endpoint requests, zero attempts and receipts, and unchanged queue counts.
