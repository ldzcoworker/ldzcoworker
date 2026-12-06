# Admission rejection attribution

CircuitBreaker.admit returns { kind: 'REJECT_OPEN', reason: 'PROVIDER_ADMISSION_OPEN', cause } at the original rejecting branch. The primitive owns the decision and its diagnosis synchronously. Only cause is new.

| Encountered predicate, in decision order | cause |
|---|---|
| Exact entry already has a trial, including pending, started or expired | TRIAL_OCCUPIED |
| Occupied entry on the later lookup after clock sampling and maintenance | TRIAL_OCCUPIED |
| Entry still inside its ordinary OPEN cooldown | OPEN_COOLDOWN |
| Time-eligible OPEN entry cannot claim a ticket because maxTickets is reached | TRIAL_CAPACITY_UNAVAILABLE |

The second occupied check preserves the original post-maintenance predicate, including a reentrant clock callback. The cause is selected in that branch without another key lookup, clock sample or snapshot. A known occupied entry still rejects with a faulty clock, at capacity and after cooldown. An unrelated entry may still bypass on unavailable state. Entry allocation pressure on a new subject follows its existing bypass path.

The three values are fixed literals and disclose no subject information. Counters are deferred to worker integration. Grant, observation, retirement, epoch, capacity and eviction code are unchanged.
