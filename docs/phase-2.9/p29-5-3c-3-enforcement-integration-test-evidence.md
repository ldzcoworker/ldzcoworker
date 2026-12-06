# Regression inventory and isolated services

| Verified scope | Distinct cases |
|---|---:|
| Full monorepo unit suite | 690, including two new |
| API integration, agent versions, model catalog, process crash and multi-provider recovery | 28 |
| Worker compatibility and fallback wiring | 29 + 44 |
| Pinned v1 native recovery | 6 |
| Primitive smoke, revision and passive native integration | 1 + 13 + 21 |
| R1 compiled lifecycle, R2 compiled pre-fetch and worker compatibility | 5 + 12 + 4 |
| Native C6–C8 and C9–C10 controls | 8 + 6 |
| New compiled-worker integration cases | 45 |
| **Distinct executed** | **912** |

The 865 historical identities include historical primitive, passive, R1 and R2 unit cases within the full unit run. The two new unit tests cover repeated completion and a rejected asynchronous metric sink. All 45 new native-runner cases use the compiled worker with real disposable persistence and are counted once as integration. There are zero additional compiled-only cases. Enforcing C10-B/C10-C extend existing native identities. Stability repetitions and the 38 requirement mappings do not add identities. The accepted 1,273 plus 47 additions yields 1,320 cumulative, with 408 historical identities outside this increment's required regression scope. The checkpoint inventory lists each executed identity. No final test failed, skipped or remained pending within the selected suites.

MongoDB used a loopback standalone listener at 27954 with data under the evidence directory. Redis used a separate loopback process on 16414 and test-specific database selections. The fixtures verify their generated database names before dropping them. The runner logs record commands and connection scopes. HTTP endpoints and credentials were synthetic. The queue assertions use actual BullMQ counts. Tasks in the new worker suite enter via executeTask. Native children in the recovery harness exercised process boundaries. Redis 5.0.14.1 emitted BullMQ's minimum-version recommendation during these runs. Deployment validation remains open.

**Initial failures and reruns**

- Initial normal build failed with TS2722 on an optional reconciliation method captured in a nested helper. The runner retained its existing checked binding and used an inline try/finally. Final typecheck, lint and normal build each completed all seven workspaces.
- The first extended suite passed 29/31. Two successful outputs differed in durationMs. The comparison now excludes only elapsed wall-clock duration from the Task result and still compares output and usage.
- The next run failed during module initialization because the queue import preceded the fixture environment bootstrap. Import order was corrected and the fixture again validated its dedicated listeners before runtime use.
- The following suite passed 41/42. A fixture attempted to update an immutable pin. It now creates a new pinned task, advances the employee version and checks the actual model on the durable row. The second-tenant case also checks that its execution traversed admission.
- The initial changed-module verifier requested a test file excluded from the normal runtime build. The final verifier checks every changed executable in the configured Program and the unit suite runs the source-only test.
- The 45-case suite passed twice, including its final stronger checkpoint and count assertions. The verifier deduplicated four repeated verbose API reporter lines against the runner's 28/28 summary. Matched outcomes and cross-run snapshot checks are recorded in the evidence, including initial failure logs.

### Reproducing the native checks

Use the normal workspace build first. Set MONGODB_URI and REDIS_URL to dedicated loopback listeners on nondefault ports, set MONGODB_DB_NAME to a disposable name ending in _integration, and enable METRICS_ENABLED with WORKER_METRICS_HOST=127.0.0.1 and WORKER_METRICS_PORT=0. Use the fixture encryption key in the checkpoint runner. The native worker files use Node's test runner.

- Run the 45-case enforcement suite with `node --test apps/worker/test/provider-admission.test.mjs`.
- Run the independent H30 schedules with `node --test --test-name-pattern="^H30 " apps/worker/test/provider-admission.test.mjs`.
- Set `ENFORCING_RACE_FIXTURE=1` in the child process environment and run `node --test apps/worker/test/multi-provider-c9-c10-crash.test.mjs` for enforcing C10-B and C10-C. Select `--test-name-pattern="C10-B: live"` for the stability runs. Clear the variable for the disabled control.

The checkpoint's run.py and individual command records give the exact arguments and isolated service settings used for each group.
