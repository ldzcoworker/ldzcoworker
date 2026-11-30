# Revision integration evidence

The final Node suite ran against compiled production API and worker modules and a standalone MongoDB instance. Its GET/POST/PATCH/DELETE requests exercised the Express provider router, real authentication and org-role middleware. Independent loopback provider servers checked the actual Authorization header and requested model in memory and retained boolean matches only. The test records contain no generated canary API key; the response checks cover both plaintext and encrypted-field exposure.

| Required cases | Behavioral evidence |
|---|---|
| A, M | Real HTTP create/patch ignores a client-selected token. Raw BSON contains a fresh UUID and encrypted credential; public DTOs omit both private fields. |
| B, E | All supported updates, including clearing optional fields, update the image with distinct tokens under one fixed Mongoose clock. Two overlapping accepted updates to separate documents have identical timestamps and independent revisions. |
| C, D | Bad URL gets 400. Member and foreign-tenant writes/deletes get 403, targeting the wrong document inside the caller's org gets 404. Complete BSON image stays equal. |
| F | Two PATCH requests compete after both have read the original revision. The actual conditional update produces one 200 and one 409. Winner's value persists. |
| G, H, K | Missing revision survives hydration and lean reads; candidate and primary resolution remain available. First accepted legacy edit installs a UUID. BSON null, number, array and malformed string remain invalid and cannot provide binding. Historical native suites exercise legacy fixture execution without revisions. |
| I, J | Bounded two-row pages, idempotent rerun, unchanged ciphertext/timestamps and malformed-row reporting. Barriers cover both orders: stale backfill skips the API winner; stale API edit conflicts after successful backfill. |
| L, S | Disable/re-enable, deletion, recreation, duplicate active config and missing config exercise the original primary and candidate resolver semantics. Recreated ID and revision both change. |
| N, P | Actual RuntimeManager reads the primary image; test wrapper rotates key and endpoint after read and before factory creation. Old endpoint receives the expected key/model and worker completes with the original five-field identity. |
| O, R | Candidate POST held by independent server. API rotates key/endpoint before response release. Subsequent candidate reaches new endpoint with new revision; original invoke and binding remain intact. |
| Q | Real credential cache returns the same adapter for unchanged inputs and distinct adapter after rotation. Both reach their own verified endpoint/key. Neither cached adapter carries a revision binding. |
| T | Legacy native primary and API process crash, six pinned single-provider recovery cases, 29 compatibility cases and 44 fallback wiring cases retain execution behavior in the tested compositions. |

**Initial failure:** the first revision run passed 10/11. The new primary test created a manager before registering a worker identity, so the production claim guard refused execution before provider resolution. The fixture now calls getWorkerRegistry, as in the native worker harness. Its loopback server checks the actual primary credential/model. Corrected run 11/11. Two additional cases covered simultaneous accepted mutations and the reverse backfill race; final run 13/13. All historical suites passed on first execution. Zero final skipped, cancelled or pending cases. The Redis security-channel suite was outside the selected API run; its historical timeout remains open.

| Distinct inventory | Actually executed |
|---|---:|
| Historical B.4 units | 611 |
| Historical API integration (four files), native compatibility, wiring, pinned recovery crashes | 28 + 29 + 44 + 6 |
| B.4 cases executed / accepted | 718 / 1,140 |
| 5.3b primitive units + relocated, byte-identical native smoke | 49 + 1 |
| New revision cases | 13 |
| Distinct final pass count this increment | **781** |
| Cumulative accepted inventory for 5.3d | **1,203** |

The monorepo unit runner passed 660 total, including the provider registry, factory and resolver tests. Raw commands, UTC epoch timestamps, working directories, isolated Redis slots and exit codes appear in revision-evidence/*.json. case-identities.json indexes unique results. Each runner's .log records its first execution; revision-rerun and revision-rerun2 preserve subsequent executions separately. Exact suite selectors are in run.py and api.json. Earlier results were never counted twice.

Dedicated local MongoDB at port 27947 (PID 19896), Redis at 16407 (PID 17040). Timestamped API scope and fixture-generated databases were confined to these instances; each revision suite verified its generated database and standalone hello before use. Test-only endpoints listened on loopback ephemeral ports. Shutdown revalidated PIDs, port and MongoDB data directory, then confirmed both listeners and all owned native actors had exited.
