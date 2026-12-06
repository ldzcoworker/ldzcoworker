# Task hierarchy and storage

An ordinary Task has none of the eleven reserved fields. parseDelegationHierarchy accepts a plain Task projection, ignores unrelated business fields and metadata, and returns legacy, root or child. A reserved field without a valid versioned shape throws, including null, empty objects and unknown versions. Pure wire IDs use 24 lowercase hex digits. The database reader requires actual BSON ObjectIds at every declared ID position and a finite BSON deadline on a marked Task. Existing organization, employee and Task paths retain their normal Mongoose casting.

| Shape | Required structural evidence |
|---|---|
| Root | Own _id equals rootTaskId, organizationId and assignedEmployeeId are present, delegationVersion=1, delegationDepth=0, valid tree. Child-only keys are forbidden. |
| Child | Positive depth ≤3, distinct own/root/parent IDs except parent equals root exactly at depth 1, BSON session, positive issuingGeneration, waveId and slot deriving delegationRequestId. targetPin.employee equals assignedEmployeeId. A child has no tree. |
| Pin | Employee ID, positive EmployeeVersion number, fingerprint schema 1 or 2 and 64 lowercase hex fingerprint. Future resolution scopes by org and Employee, verifies the immutable snapshot and rechecks live eligibility. |

Task schema fields are optional with no defaults. Mixed paths preserve exact BSON types for the document validation hook. Hydrated reads that need authority must explicitly decode. A raw read, lean query, direct collection write, query update or middleware bypass provides no validation or permission by itself. In-memory document flagging is not an authenticated issuer. Future nested mutation requires a dedicated whole-roster CAS and verified write predicates. Funding, envelope, immutable bootstrap context, join and stop data belong to later gates.

Task cycles fail structure checks within the bounded roster. Different Task IDs can still designate the same Employee. Future admission loads the tenant-scoped root and parent path and verified Employee pins from authoritative records, rejects the target Employee anywhere on that path including the issuer, and permits unrelated branches to use the same specialist subject to policy. A child-supplied path cannot establish the existence, tenant, grants or ownership of any referenced record.
