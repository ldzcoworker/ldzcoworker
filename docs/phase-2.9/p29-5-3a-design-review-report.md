# P29-5.3a independent design review • 29 November 2026

**Design audit complete. PRV-04 is in design review.** The proposed breaker is a process-local advisory admission check on the already authorized exact target. It can save a physical call when the target is OPEN. The task then takes its ordinary fenced failure path. No automatic wait or new ordinal follows. The existing budget, ledger, checkpoint, generation and recovery protocols continue to decide what physically happened.

## Decisions requiring approval

1. Accept per-worker protection, possible simultaneous calls from other workers and loss of health knowledge on restart. Approve bypass of optional health for unavailable storage or exhausted local capacity while all ordinary admission rules still apply.
2. Accept terminal local PROVIDER_ADMISSION_OPEN before reserve for an otherwise eligible exact target. This can fail a task even if a later pinned candidate is healthy. Waiting or advancing on this evidence would require a new durable policy decision.
3. Approve the health classification, threshold, cooldown, trial and retention bounds for deterministic testing. They are proposals, not production settings. Approve only passive task traffic as trial traffic.
4. Before runtime enforcement, approve an authoritative nonsecret configuration revision across all relevant writers. The current timestamp/index/schema cannot prove rotation isolation. Legacy/v1 need verified identity propagation and separate compatibility review.
5. Decide whether instance-local metrics suffice initially or authorize an authenticated ephemeral read-only projection for tenant operations snapshots. No cross-process publication, API, UI or credential changes are authorized by this document.

## Verification record

All commands below ran from F:/AICoworker. Verification scripts and outputs are preserved under the checkpoint's design-evidence directory. The read-only preflight loaded the accepted CSV, distinguished project entries from checkpoint-only evidence, checked unique paths, sizes and SHA-256, and checked for unlisted project files using B.4's inventory roots/exclusions (installed node_modules, .tools, .e2e and test-results). It verified 1,440 entries including 1,338 live project files and 102 checkpoint-only entries. The pre-design copy has the same verified manifest as the accepted checkpoint.

```powershell
python 'C:/AICoworker-53a-audit-20261129110512/pre.py'
node 'C:/AICoworker-backup-PRV03-B4-verified-20261129-102545/evidence/emit.cjs' | Tee-Object 'C:/AICoworker-53a-audit-20261129110512/emit.log'
python 'C:/AICoworker-53a-audit-20261129110512/protected.py'
python 'C:/AICoworker-53a-audit-20261129110512/sources.py'
python 'C:/AICoworker-53a-audit-20261129110512/post.py'
```

The accepted and pre-design manifest digest is `35f3096ea88c59f6e5bae6a127905e4d24f706f63b5f09baf56b59a917ce1a0c`. Pre-design backup: `C:/AICoworker-backup-53a-pre-20261129110512`. Post-design checkpoint: `C:/AICoworker-backup-53a-design-20261129111134`. Its manifest is external to its own entry list. The handover reports its independent SHA-256. post.py allows exactly four existing document changes plus the six named deliverables, verifies all other accepted project and evidence bytes, and reads back each copied entry. The evidence index covers 17 original architectural and reliability documents.

The TS 5.9.3 in-memory emit verified 29 modules against normal dist using the accepted printer; no build outputs were written. Protected budget raw TS/JS matched `0035d57bb5a64b83d33ec3ae73dd38e27b907279def56dae8537a28ab47ad0f3` and `6493a233bb3d0fed53ccb7fca40bb7a34eaec9e4af5a10d57fe1184d0168303a`. Normalized budget and selector matched `f0453de9d89cb8ee92588bb23922b1e0224f42ff9bb39a751f3d2fd69c9b6402` and `aef588330b1ef8870754627af90a70b634f17ff460a94d60bd085d8e962089f4`. No services, provider calls or test suites were needed for this documentation increment. B.4 remains the source of the 1,140-test result, 13 crash scenarios and C8 control.

## Sign-off

| Item | Disposition |
|---|---|
| PRV-03 baseline / pre-design backup / unexplained workspace differences | VERIFIED / VERIFIED / NONE |
| Actual provider execution paths | AUDITED. [Repository audit](p29-5-3a-provider-health-repository-audit.md) |
| Existing health/breaker capabilities | Connection test, runtime metrics and infrastructure readiness exist. No production provider breaker or passive keyed health store found. |
| State machine / identity and tenant scope / storage | PROPOSED / PROPOSED / bounded process-local advisory store |
| OPEN vs pinned fallback / HALF_OPEN trial / legacy compatibility | RESOLVED IN DESIGN / DESIGNED / DESIGNED. [Contract](p29-5-3a-circuit-breaker-contract.md) |
| Provider health and operations contract | PROPOSED. Cross-process snapshot delivery requires approval. |
| Failure classification | COMPLETE. [Classification matrix](p29-5-3a-failure-classification-matrix.md) |
| Failure-mode analysis / PRV-04 acceptance matrix | COMPLETE / COMPLETE. [H01–H30](p29-5-3a-reliability-test-plan.md) |
| Canonical documentation | RECONCILED. Runtime proposal, roadmap 503 scenario, ADR-012 and backlog point to current pinned contract. Historical proposal wording retained at its source or in the accepted checkpoint. |
| Four protected hashes / production source modified / new dependencies | MATCH / NONE / NONE |
| Historical test baseline / fresh test execution | 1,140 / no test commands run |
| Post-design checkpoint | VERIFIED individually by size and SHA-256; see external manifest and handover digest |
| P29-5.3a design audit / 5.3b implementation / PRV-04 implementation | COMPLETE / NOT STARTED / NOT STARTED |
| PRV-03 code reliability / production ledger default / production activation | COMPLETE / DISABLED / BLOCKED |
| Staging readiness / P29-6 delegation | NOT VALIDATED / NOT STARTED |

The [implementation sequence](p29-5-3a-implementation-plan.md) recommends pure 5.3b work only after design approval. Production routing isolation, mixed-version safety, rollback and staging validation, the intermittent Redis security-channel timeout and deferred ModelProfile hardening retain separate owners/scopes. No claim of exactly-once remote execution follows from either the historical tests or this design.
