# Gate B.4 distinct test inventory

| Runner / suite | Historical | New B.3c |
|---|---:|---:|
| Workspace unit — shared / agent-runtime / web / worker / API | 95 / 265 / 49 / 44 / 158 | 0 |
| API Vitest integration | 224 | 8 |
| Worker Vitest integration | 169 | 0 |
| Playwright Chromium | 9 | 0 |
| Native compiled budget and provider-ledger tests | 3 | 0 |
| Native deterministic provider recovery | 23 | 0 |
| Native B.2c forced process termination | 6 | 0 |
| B.3b native compatibility and fallback wiring | 29 + 44 | 0 |
| C6/C7 native crash | 0 | 6 |
| C8 native normal control and remote-receipt crash | 0 | 2 |
| C9/C10 native crash and live race | 0 | 6 |
| **Distinct cases** | **1,118** | **22** |

The total is **1,140**. The 13 acceptance scenarios comprise two C6, four C7, one C8 crash, three C9 and three C10 cases. C8's normal control is a fourteenth native case. GA1–GA8 complete the 22 additions.

The root unit command dispatches five package test scripts. The API integration glob includes the GA file alongside the 25 historical files. All eight GA identities have the prefix GA1 through GA8 in `p29-5-2b-3c-multi-provider-crash.integration.test.ts`. Subtracting those eight from the API runner's 232 leaves 224 historical API cases. Worker integration discovers TypeScript tests in its integration directory. Neither Vitest integration command collects the worker's handwritten native MJS suites. Those run via Node against dist modules. The API P29-3g crash cases stay within the 224; the six B.2c process-death cases have their own Node runner and six distinct boundaries.

Of the earlier 101 targeted cases, 79 were already historical (6 B.2c + 29 compatibility + 44 wiring). The other 22 are the additions above. The previous 18 stability executions and the two supplementary B.4 observation executions contribute zero new identities. The checkpoint's case-inventory.json indexes verbose integration case names, unit files with case counts, Playwright cases and native cases. Per-command JSON records give the working directory, expanded command, database scope, UTC timestamps and exit status.
