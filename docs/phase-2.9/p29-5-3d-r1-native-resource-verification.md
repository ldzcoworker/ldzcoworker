# Native resource verification on the normal build

The accepted harness ran unchanged for the before runs. The final harness used the independently recomputed raw adapter digest in its provenance assertion. It did not replace fetch or deadlines or call process.exit. A separate server in the diagnostic child consumed every request body before replying or resetting the connection. All durations are measured from closing the server and draining the inspection turns to natural beforeExit. The timer handles, endpoint POSTs and lifecycle callbacks supply the correctness evidence. The original diagnostic counts transport entry immediately after native fetch returns its promise, rather than wrapping native fetch.

| Pre-edit schedule | Complete POSTs | Settled | Referenced timers | Natural idle, ms |
|---|---:|---:|---:|---:|
| success | 12 | 12 | 0 | 1.171 |
| checkpoint reset | 12 | 12 | 6 | 1784.849 |
| workspace reset | 12 | 12 | 6 | 1789.792 |
| default reset | 24 | 24 | 12 | 59998.090 |

| Final independent run | Child PID | Complete POSTs | Resets | Entered / settled | Referenced timers | Natural idle, ms |
|---|---:|---:|---:|---|---:|---:|
| after-success-1 | 25512 | 12 | 0 | 12 / 12 | 0 | 1.963 |
| after-success-2 | 25324 | 12 | 0 | 12 / 12 | 0 | 1.196 |
| after-success-3 | 11736 | 12 | 0 | 12 / 12 | 0 | 0.848 |
| after-reset-1 | 22244 | 12 | 6 | 12 / 12 | 0 | 0.856 |
| after-reset-2 | 16272 | 12 | 6 | 12 / 12 | 0 | 8.365 |
| after-reset-3 | 24784 | 12 | 6 | 12 / 12 | 0 | 0.895 |
| after-normal-1 | 19888 | 12 | 6 | 12 / 12 | 0 | 2.580 |
| after-normal-2 | 20668 | 12 | 6 | 12 / 12 | 0 | 1.481 |
| after-normal-3 | 18720 | 12 | 6 | 12 / 12 | 0 | 1.639 |
| after-default-1 | 6024 | 24 | 12 | 24 / 24 | 0 | 0.888 |
| after-default-2 | 19792 | 24 | 12 | 24 / 24 | 0 | 0.709 |
| after-default-3 | 19292 | 24 | 12 | 24 / 24 | 0 | 1.179 |

All 12 final runs returned zero. The two short reset roles are independent processes using the normal build. The checkpoint records exact commands, resolved adapter, PID, raw hash, start/end timestamps and unedited child output. Default-timeout children exercised 24 POSTs each, including 12 real connection resets. No latency SLA is inferred from the duration samples.
