# QA-53D-01 barrier hardening

The R1 differential waited on body.entered even after the enforcing task had already persisted EXECUTION_DEADLINE_EXCEEDED. The disabled peer reached the body and eventually persisted PROVIDER_OUTCOME_UNKNOWN. Once the event became unreachable the original waiter had no termination signal.

The current test helper races the expected boundary against task settlement, optional child exit and a finite independent watchdog. It detaches the timer in finally. Failure releases the gate and attempts a bounded join. The deadline differential attaches persisted state to the diagnostic. Native IPC waits observe the original child result/exit and have a 30-second watchdog. A held POST also observes child exit. Owned endpoint and child cleanup runs in finally.

The new QA-53D-01 test drives an already-terminal task against an unreachable barrier, observes an explicit terminal error, checks release, then drives child exit and finite watchdog paths. qa.log and qa-final.log both passed. Full serial enforcement differential passed with the original 1,800 ms deadline, real transport and matching dispositions. The prior divergent schedule remains recorded. Its underlying timing cause was not inferred from the passing rerun.
