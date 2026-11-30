# Provider configuration writers and readers

The audit searched source, native fixtures, test setup, seed/import/migration scripts, direct collection references and model use across the accepted project. The checkpoint retains the matching repository references and a writer path/line inventory. External operations and revision-unaware binaries require operator verification before rollout.

| Class | Location and path | Revision behavior |
|---|---|---|
| Production create | apps/api/src/routes/llm-provider.routes.ts → services/llm-provider.service.ts createProviderConfig | Authenticated owner/admin; membership checked in service. Explicit fields, encrypted key, server UUID in same create. |
| Production update | Same router → updateProviderConfig | Owner/admin route. Display name, credential rotation, endpoint, default model, disable and re-enable all take one scoped revision CAS. Invalid requests, permission failure or lost CAS leave the target unchanged by that request. |
| Production delete | Same router → deleteProviderConfig | Owner-only HTTP route, scoped findOneAndDelete. Identity ceases to exist. |
| Maintenance | packages/database/src/provider-config-revision-backfill.ts | Bounded, explicit raw collection update; only previously missing revision can be established. |
| Direct fixtures | API agent-versions, P29-3g-5/6 crash, P29-4-2 HTTP, P29-5-2b-3c crash; worker ledger-provider and P29-3g-1/2/3/4 suites; native fallback compatibility/wiring/execution, GA2 and C6–C10 fixtures | Setup can insert legacy documents, edit credentials/config or delete records without rotating. These are test-only writers. New revision tests also deliberately insert malformed/missing cases. |
| Cleanup | apps/api/src/test-utils/db.ts and isolated integration/worker fixture teardown | Deletes fixture records or drops a disposable DB. No retained revision. |
| Read only | API employee validation and get/list/decrypt; worker ports.ts, fallback-candidate.ts; credential registry | No writer semantics. General primary findOne retains its original ambiguity behavior; v2 requires exactly one active config. |
| External/unverified | Direct DB console clients, maintenance/import tools outside this checkout, old API binaries, restored backups | Can bypass the service and change values without advancing revision. No enforcement against them is claimed. |

No other production Mongoose save, updateMany, bulkWrite, native-collection mutation, seed job or startup migration of this collection was identified. The old read/modify/save path was replaced at its source. Provider configuration routes and public DTO fields remain compatible. Historical fixture mutations and assertions were preserved.
