# Capacity and resource lifecycle

Three independent Node processes ran three saturation/retirement cycles at each breaker configuration with diagnostic --expose-gc. Measurements cover warm-up, steady occupancy and post-sweep. The harness itself retains input subjects through the end of each cycle. Process heap includes those inputs. Raw memory and timing records are in provider-health-final-1-{1,2,3}.data.json.

| Bound | Default | Maximum |
| --- | --- | --- |
| Breaker subjects / per organization / tickets | 1024 / 64 / 1024 | 4096 / 256 / 4096 |
| Failure threshold / cooldown / observation window | 3 / 30 s / 30 s | 10 / 300 s / 120 s |
| Inactive retention | 900 s | 3600 s |
| Passive subjects / tenant / handles | 1024 / 64 / 1024 | 1024 / 64 / 1024 |
| Passive TTL / observation lifetime | 900 s / 30 s | 900 s / 30 s |
| Subject component | 1–128 allowlisted ASCII characters | 128 characters |

## Measurements in MiB

| Cap | Stage | Heap used | Heap total | RSS | External | Subjects/tickets | Passive subjects/handles |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1024 | before | 8.004–8.349 | 26.383–43.383 | 81.863–98.289 | 2.733–2.764 | 0/0 | 0/0 |
| 1024 | half pending, half started | 8.895–8.927 | 26.383–43.383 | 81.922–98.203 | 2.764–2.764 | 1024/1024 | 1024/1024 |
| 1024 | expired occupied | 8.729–8.756 | 26.383–43.383 | 82.023–98.305 | 2.764–2.764 | 1024/1024 | 0/0 |
| 1024 | retired and swept | 8.319–8.368 | 27.383–43.633 | 82.082–98.422 | 2.764–2.764 | 0/0 | 0/0 |
| 4096 | before | 8.151–8.206 | 73.883–74.633 | 135.438–138.539 | 2.764–2.764 | 0/0 | 0/0 |
| 4096 | half pending, half started | 11.025–11.044 | 79.883–80.383 | 136.047–138.105 | 2.764–2.764 | 4096/4096 | 1024/1024 |
| 4096 | expired occupied | 10.919–10.951 | 76.383–80.383 | 137.047–138.922 | 2.764–2.764 | 4096/4096 | 0/0 |
| 4096 | retired and swept | 8.269–9.340 | 75.883–81.133 | 137.305–138.434 | 2.764–2.764 | 0/0 | 0/0 |

Every subject was protected OPEN before admission. Half the trials started, half remained pending. Advancing beyond both observation expiry and cooldown left all trial slots occupied. NaN and backward time retained occupied rejection. An unrelated subject received advisory bypass. Retirement with a foreign subject failed. Authorized retirement released each slot and discarded expired results. All nine end samples per capacity had zero tracked subjects, tickets and handles after the retention sweep. Real HTTP timer counts are in the timer and H30 reports. The primitive has no HTTP or persistence port.

The public threshold saturates at its configured bound. The capacity-drop and passive observation counters clamp at Number.MAX_SAFE_INTEGER in the protected source. Their astronomical upper edge was reviewed statically. Input length 128/129, exact retention, per-tenant saturation, entry churn and optional sink faults were exercised. These finite runs establish bounded behavior under the measured workloads.
