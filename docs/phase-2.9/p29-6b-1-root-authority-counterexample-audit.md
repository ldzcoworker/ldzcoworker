# Root authority and a stale descendant

1. A owns descendant P at generation G and reads root R at revision V.
2. A pauses. Cancellation or takeover makes P terminal or gives B generation G+1. R remains at V.
3. A's update matching only R and V can still succeed. A second read of P can itself precede a pause. Standalone MongoDB supplies no atomic predicate over both documents.

| Case | Permitted completion in the proposed design | Forbidden outcome |
|---|---|---|
| No parent commit | No operation exists. Only the parent Task CAS matching org, running owner, G and exact base pointer may activate an immutable wait manifest, release ownership and authorize the wave. | A cannot consume a lifetime slot, escrow, materialize, arm or publish by presenting its observation of P. |
| Commit before ownership loss | An independently authorized reconciler can adopt the exact manifest and finish the committed operation. It must match retained certificate, parent/root, generation, pins and child IDs. Root stores a single disposition per op. Budget owner checks the matching funding or void tombstone. | Inventing a new member, changing the pin, charging twice, or using a terminal parent as fresh authority. |
| Intermediate encumbrance | A delayed completion of a previously committed operation can consume a lifetime slot permanently or temporarily hold approved funds. A matching shell can remain inert. Stop vs arm serializes on the root; fund vs void serializes on the issuer budget. | An encumbrance cannot authorize a claim, publication or external effect. A pre-arm stop forbids subsequent arm. Lost acknowledgments cannot release money without durable evidence. |

The design resolves fresh stale issuance **conditionally** through the parent commit. Current cancellation, recovery and terminal Task writers do not promise root-stop ordering. A direct terminal write on P with R unchanged can race arm, or a stale coordinator can re-present old evidence after an unguarded wait replacement. The deployment invariant therefore remains open. Require an immutable certificate with base pointer/nonce and a permanent root disposition, serialize branch closure with admission/arm, seal or void outstanding rights before replacement of the wait, and cover every terminal/retry/delete path. A stop winning before arm permits no executable new descendant. A prior winning arm can require reconciliation and claim guards. No existing code or test here proves cross-document ownership or atomic revocation with an external side effect.
