# Provenance needed for a stable action

AgentMessage persists a BSON _id, org, Task, session, role, step, timestamp and mixed toolCalls. The worker messagePort.append returns no stored ID. listBySession orders by timestamp and maps messages to role/content/tool fields, omitting _id. RuntimeCheckpoint uniquely indexes taskId and stores messageCursor, lastCommittedStep, session, generation and version. commitCheckpoint writes the row then CASes Task.activeCheckpoint. Restoration checks the exact pointer and message count, and examines unresolved tool/approval evidence. The durable provider turn distinguishes confirmed outcomes and ambiguous dispatch. Its attempt receipts do not bind an assistant BSON message plus action ordinal to a Task pointer.

| Proposed property | Evidence today |
|---|---|
| Durable row identity and session | Mongo stores both across restart. Recovery can inspect a scoped row. |
| Immutable confirmed operation surviving restart/takeover | No checkpoint field authenticates message ID, action position, contents and session together. The mutable row and an ordered read are insufficient. |
| Distinguish identical arguments at two slots | Pure cursor encoding distinguishes them. There is no authenticated slot input from restore. |
| Resist LLM choice, cross-session reuse and ambiguous history | Tool call IDs and arguments are model data. Shape checks and a scoped hash do not verify provenance. Hold on ambiguity. |

For 6b.2, accept only a fixture certificate or independently verified durable parent commit. For 6e, persist confirmed assistant ID, immutable ordered action digest, logical turn and ordinal under org/root/parent/session, with provider outcome proof. Bind prepared bytes to the exact base pointer, candidate tuple and activation nonce. Keep at most two images inside the existing uniquely indexed checkpoint row. The Task CAS is the only authority selecting an exact image. A prepared image cannot issue resources. Preserve the old image across all crash windows; reclaim only when the pointer proves obsolescence or activation is durably fenced. Restore must reject conflicting bytes, foreign sessions, missing messages and ambiguous provider history across genuine process takeover. Runtime cursor provenance is deferred.
