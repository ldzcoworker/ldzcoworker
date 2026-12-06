# Admission and worker measurements

Single-process monotonic measurements on Intel(R) Core(TM) i5-8250U CPU @ 1.60GHz, 8 logical CPUs, 15.877 GiB, Windows 10.0.26300, Node v26.12.1. Three independent processes per configuration. Raw samples and commands are in 53d-final-evidence under provider-health-final and worker-health-final.

Worker timings cover serial direct compiled RuntimeManager execution of immutable pinned-v2 task clones. Each uses the same primary loopback HTTP success body, model, pricing, DB and queue configuration. Each mode has two warm-ups and fifteen timed tasks per process. Mode order rotates each run. Each task sent one POST and charged 4 input tokens, 1 output token and 3 cost micros. Provider time surrounds the resolved adapter invocation. The fixture counts Mongoose debug operations during execution. Validation reads and task cloning fall outside that interval. Throughput uses timed execution intervals. CPU is process CPU time divided by elapsed time, expressed as a percentage of one logical core. Heap is the mean sampled process heap used.

## Worker task latency in milliseconds

| Exporter | Mode | N | p50 | p95 | p99 | Max | Tasks/s | CPU % | DB operations | Heap MiB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | disabled | 45 | 154.202 | 232.975 | 261.354 | 261.354 | 6.167 | 81.563 | [88] | 50.862 |
| 1 | passive | 45 | 150.112 | 174.702 | 277.094 | 277.094 | 6.459 | 82.117 | [88] | 48.482 |
| 1 | enforcing | 45 | 149.579 | 207.297 | 231.273 | 231.273 | 6.474 | 80.904 | [88] | 49.750 |
| 0 | disabled | 45 | 150.443 | 172.824 | 284.166 | 284.166 | 6.425 | 78.936 | [88] | 52.219 |
| 0 | passive | 45 | 149.585 | 180.205 | 202.776 | 202.776 | 6.522 | 83.603 | [88] | 51.652 |
| 0 | enforcing | 45 | 149.780 | 173.297 | 178.213 | 178.213 | 6.595 | 80.186 | [88] | 53.591 |

## Provider invocation in milliseconds

| Exporter | Mode | N | p50 | p95 | p99 | Max |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | disabled | 45 | 1.149 | 1.819 | 2.402 | 2.402 |
| 1 | passive | 45 | 1.130 | 2.203 | 3.092 | 3.092 |
| 1 | enforcing | 45 | 1.076 | 2.153 | 2.848 | 2.848 |
| 0 | disabled | 45 | 1.094 | 1.847 | 3.035 | 3.035 |
| 0 | passive | 45 | 1.150 | 1.838 | 2.224 | 2.224 |
| 0 | enforcing | 45 | 1.068 | 1.795 | 1.888 | 1.888 |

## Compiled primitive latency in microseconds

Each process uses eight warm-ups and 64 measured calls per operation. The retention sweep is one measurement per occupancy per process. Setup and cleanup are outside the measured call. CPU includes the sampling calls and has coarse Windows resolution. Rates are reciprocals of measured mean duration. The last column gives actual subjects/tickets after that batch. Near-empty starts with two subjects. Capacity bypass first fills the entire ticket pool. Churn may change the ending subject occupancy.

| Cap | Initial fraction | Operation | N | p50 | p95 | p99 | Max | Ops/s | CPU % | End occupancy |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1024 | 0 | closed grant | 192 | 4.300 | 18.700 | 59.200 | 89.200 | 131,976.904 | 0.000 | 2/0 |
| 1024 | 0 | success observation | 192 | 6.500 | 18.800 | 53.700 | 64.300 | 111,621.417 | 0.000 | 2/0 |
| 1024 | 0 | snapshot | 192 | 4.300 | 10.800 | 28.400 | 58.300 | 154,167.336 | 1,204.432 | 2/0 |
| 1024 | 0 | open rejection | 192 | 4.100 | 16.000 | 32.900 | 36.400 | 157,609.588 | 1,313.413 | 2/0 |
| 1024 | 0 | half-open grant | 192 | 4.500 | 16.900 | 48.600 | 65.800 | 139,849.953 | 1,092.578 | 2/0 |
| 1024 | 0 | occupied rejection | 192 | 3.500 | 10.000 | 19.900 | 35.000 | 206,030.690 | 1,716.922 | 2/1 |
| 1024 | 0 | started finalization | 192 | 4.000 | 10.200 | 28.700 | 33.600 | 174,799.709 | 0.000 | 2/0 |
| 1024 | 0 | capacity bypass | 192 | 10.800 | 13.700 | 133.400 | 134.100 | 77,123.920 | 0.000 | 2/1024 |
| 1024 | 0 | multi-organization churn | 192 | 10.600 | 19.200 | 26.200 | 243.800 | 84,206.833 | 0.000 | 74/0 |
| 1024 | 0 | retention sweep | 3 | 93.900 | 97.200 | 97.200 | 97.200 | 10,548.523 | — | 0/0 |
| 1024 | 0.25 | closed grant | 192 | 18.600 | 25.500 | 206.400 | 212.200 | 42,669.511 | 355.579 | 256/0 |
| 1024 | 0.25 | success observation | 192 | 18.500 | 33.000 | 290.000 | 471.400 | 41,840.092 | 326.876 | 256/0 |
| 1024 | 0.25 | snapshot | 192 | 10.100 | 10.800 | 32.600 | 198.900 | 91,808.923 | 0.000 | 256/0 |
| 1024 | 0.25 | open rejection | 192 | 9.900 | 10.500 | 19.500 | 150.800 | 96,925.640 | 0.000 | 256/0 |
| 1024 | 0.25 | half-open grant | 192 | 10.100 | 11.900 | 29.900 | 31.600 | 96,710.825 | 0.000 | 256/0 |
| 1024 | 0.25 | occupied rejection | 192 | 8.700 | 10.400 | 16.000 | 20.100 | 109,004.201 | 0.000 | 256/1 |
| 1024 | 0.25 | started finalization | 192 | 9.100 | 12.800 | 18.700 | 149.800 | 96,492.110 | 0.000 | 256/0 |
| 1024 | 0.25 | capacity bypass | 192 | 17.400 | 19.400 | 134.300 | 134.700 | 51,608.741 | 430.073 | 256/1024 |
| 1024 | 0.25 | multi-organization churn | 192 | 25.900 | 31.600 | 136.000 | 137.400 | 35,924.782 | 299.373 | 328/0 |
| 1024 | 0.25 | retention sweep | 3 | 48.300 | 60.300 | 60.300 | 60.300 | 19,267.823 | — | 0/0 |
| 1024 | 0.5 | closed grant | 192 | 15.400 | 18.500 | 137.900 | 147.200 | 56,386.009 | 0.000 | 512/0 |
| 1024 | 0.5 | success observation | 192 | 15.700 | 18.600 | 26.200 | 139.900 | 59,632.885 | 0.000 | 512/0 |
| 1024 | 0.5 | snapshot | 192 | 15.600 | 18.300 | 140.000 | 157.700 | 57,936.029 | 0.000 | 512/0 |
| 1024 | 0.5 | open rejection | 192 | 15.300 | 16.000 | 44.200 | 123.800 | 61,766.125 | 482.548 | 512/0 |
| 1024 | 0.5 | half-open grant | 192 | 15.600 | 16.600 | 23.700 | 148.800 | 60,562.092 | 0.000 | 512/0 |
| 1024 | 0.5 | occupied rejection | 192 | 15.300 | 17.500 | 27.500 | 28.300 | 63,064.543 | 0.000 | 512/1 |
| 1024 | 0.5 | started finalization | 192 | 16.200 | 20.700 | 139.200 | 176.400 | 54,891.646 | 457.430 | 512/0 |
| 1024 | 0.5 | capacity bypass | 192 | 24.400 | 30.600 | 218.500 | 226.200 | 34,553.504 | 287.946 | 512/1024 |
| 1024 | 0.5 | multi-organization churn | 192 | 43.900 | 71.400 | 162.700 | 243.300 | 20,503.182 | 0.000 | 584/0 |
| 1024 | 0.5 | retention sweep | 3 | 61.300 | 63.400 | 63.400 | 63.400 | 16,519.824 | — | 0/0 |
| 1024 | 0.9 | closed grant | 192 | 26.300 | 29.300 | 38.100 | 150.000 | 36,461.696 | 303.847 | 921/0 |
| 1024 | 0.9 | success observation | 192 | 26.900 | 31.800 | 48.900 | 148.700 | 35,169.988 | 0.000 | 921/0 |
| 1024 | 0.9 | snapshot | 192 | 26.800 | 44.100 | 173.900 | 246.000 | 32,225.579 | 251.762 | 921/0 |
| 1024 | 0.9 | open rejection | 192 | 26.700 | 28.900 | 36.300 | 38.700 | 37,187.682 | 0.000 | 921/0 |
| 1024 | 0.9 | half-open grant | 192 | 26.500 | 31.300 | 66.000 | 142.800 | 35,423.701 | 0.000 | 921/0 |
| 1024 | 0.9 | occupied rejection | 192 | 26.300 | 34.100 | 172.400 | 272.900 | 33,565.260 | 279.710 | 921/1 |
| 1024 | 0.9 | started finalization | 192 | 27.500 | 56.900 | 138.200 | 155.000 | 29,291.512 | 244.096 | 921/0 |
| 1024 | 0.9 | capacity bypass | 192 | 35.800 | 64.900 | 160.200 | 253.100 | 24,077.952 | 188.109 | 921/1024 |
| 1024 | 0.9 | multi-organization churn | 192 | 77.100 | 85.000 | 205.500 | 215.200 | 12,572.686 | 196.448 | 993/0 |
| 1024 | 0.9 | retention sweep | 3 | 89.300 | 100.900 | 100.900 | 100.900 | 10,748.836 | — | 0/0 |
| 1024 | 1 | closed grant | 192 | 30.400 | 36.500 | 94.300 | 176.900 | 30,897.972 | 0.000 | 1024/0 |
| 1024 | 1 | success observation | 192 | 30.800 | 35.000 | 178.900 | 181.200 | 30,648.405 | 255.403 | 1024/0 |
| 1024 | 1 | snapshot | 192 | 30.800 | 43.500 | 199.400 | 253.600 | 28,042.297 | 467.372 | 1024/0 |
| 1024 | 1 | open rejection | 192 | 30.700 | 36.600 | 66.400 | 75.500 | 31,459.422 | 0.000 | 1024/0 |
| 1024 | 1 | half-open grant | 192 | 30.700 | 34.000 | 156.500 | 254.900 | 30,392.250 | 0.000 | 1024/0 |
| 1024 | 1 | occupied rejection | 192 | 30.200 | 31.500 | 41.400 | 60.000 | 32,659.726 | 255.154 | 1024/1 |
| 1024 | 1 | started finalization | 192 | 31.400 | 59.300 | 135.900 | 169.900 | 27,462.704 | 0.000 | 1024/0 |
| 1024 | 1 | capacity bypass | 192 | 39.500 | 44.000 | 171.900 | 173.100 | 23,837.310 | 198.644 | 1024/1024 |
| 1024 | 1 | multi-organization churn | 192 | 91.100 | 142.900 | 308.400 | 335.500 | 9,936.602 | 155.259 | 1024/0 |
| 1024 | 1 | retention sweep | 3 | 103.300 | 129.600 | 129.600 | 129.600 | 8,947.211 | — | 0/0 |
| 4096 | 0 | closed grant | 192 | 5.100 | 8.400 | 39.000 | 39.400 | 195,459.636 | 0.000 | 2/0 |
| 4096 | 0 | success observation | 192 | 4.900 | 6.200 | 7.800 | 18.200 | 211,663.543 | 1,653.621 | 2/0 |
| 4096 | 0 | snapshot | 192 | 4.500 | 6.200 | 22.900 | 23.000 | 213,618.158 | 0.000 | 2/0 |
| 4096 | 0 | open rejection | 192 | 4.600 | 9.100 | 19.100 | 29.400 | 197,999.381 | 0.000 | 2/0 |
| 4096 | 0 | half-open grant | 192 | 5.800 | 7.400 | 21.800 | 25.800 | 175,182.482 | 0.000 | 2/0 |
| 4096 | 0 | occupied rejection | 192 | 2.600 | 4.800 | 7.300 | 16.500 | 315,426.318 | 2,628.553 | 2/1 |
| 4096 | 0 | started finalization | 192 | 4.000 | 6.900 | 9.700 | 11.000 | 214,597.072 | 0.000 | 2/0 |
| 4096 | 0 | capacity bypass | 192 | 43.900 | 87.400 | 213.900 | 310.300 | 19,512.790 | 152.444 | 2/4096 |
| 4096 | 0 | multi-organization churn | 192 | 8.600 | 13.400 | 21.300 | 21.400 | 113,180.854 | 0.000 | 74/0 |
| 4096 | 0 | retention sweep | 3 | 17.400 | 19.300 | 19.300 | 19.300 | 55,762.082 | — | 0/0 |
| 4096 | 0.25 | closed grant | 192 | 30.000 | 34.500 | 56.000 | 57.300 | 32,577.711 | 271.481 | 1024/0 |
| 4096 | 0.25 | success observation | 192 | 30.400 | 34.000 | 40.600 | 163.100 | 31,823.908 | 0.000 | 1024/0 |
| 4096 | 0.25 | snapshot | 192 | 30.300 | 35.200 | 49.600 | 51.800 | 32,329.219 | 0.000 | 1024/0 |
| 4096 | 0.25 | open rejection | 192 | 29.900 | 33.700 | 39.300 | 39.900 | 33,060.697 | 0.000 | 1024/0 |
| 4096 | 0.25 | half-open grant | 192 | 30.300 | 33.200 | 38.000 | 56.100 | 32,531.897 | 0.000 | 1024/0 |
| 4096 | 0.25 | occupied rejection | 192 | 30.100 | 52.000 | 63.400 | 65.200 | 30,921.360 | 0.000 | 1024/1 |
| 4096 | 0.25 | started finalization | 192 | 30.400 | 35.600 | 48.500 | 49.400 | 32,030.963 | 0.000 | 1024/0 |
| 4096 | 0.25 | capacity bypass | 192 | 69.400 | 77.400 | 198.500 | 200.800 | 13,772.129 | 215.190 | 1024/4096 |
| 4096 | 0.25 | multi-organization churn | 192 | 85.900 | 101.400 | 152.700 | 157.600 | 11,329.506 | 94.413 | 1096/0 |
| 4096 | 0.25 | retention sweep | 3 | 91.200 | 99.700 | 99.700 | 99.700 | 10,737.294 | — | 0/0 |
| 4096 | 0.5 | closed grant | 192 | 57.700 | 64.000 | 147.100 | 261.600 | 16,713.092 | 269.847 | 2048/0 |
| 4096 | 0.5 | success observation | 192 | 58.200 | 69.100 | 203.800 | 273.100 | 16,082.288 | 125.643 | 2048/0 |
| 4096 | 0.5 | snapshot | 192 | 58.200 | 61.400 | 84.300 | 103.300 | 16,986.190 | 0.000 | 2048/0 |
| 4096 | 0.5 | open rejection | 192 | 57.800 | 63.800 | 221.200 | 248.700 | 16,373.172 | 400.802 | 2048/0 |
| 4096 | 0.5 | half-open grant | 192 | 58.000 | 65.500 | 96.400 | 131.500 | 16,731.880 | 0.000 | 2048/0 |
| 4096 | 0.5 | occupied rejection | 192 | 57.500 | 62.900 | 204.300 | 210.900 | 16,603.251 | 268.073 | 2048/1 |
| 4096 | 0.5 | started finalization | 192 | 58.200 | 65.000 | 98.200 | 102.400 | 16,734.359 | 0.000 | 2048/0 |
| 4096 | 0.5 | capacity bypass | 192 | 97.800 | 161.000 | 271.400 | 323.500 | 9,470.865 | 157.848 | 2048/4096 |
| 4096 | 0.5 | multi-organization churn | 192 | 157.000 | 187.400 | 352.200 | 356.000 | 6,156.530 | 99.402 | 2120/0 |
| 4096 | 0.5 | retention sweep | 3 | 196.800 | 206.400 | 206.400 | 206.400 | 5,070.137 | — | 0/0 |
| 4096 | 0.9 | closed grant | 192 | 103.000 | 114.800 | 255.700 | 304.100 | 9,264.889 | 154.415 | 3686/0 |
| 4096 | 0.9 | success observation | 192 | 103.000 | 137.700 | 245.100 | 246.300 | 9,232.545 | 76.938 | 3686/0 |
| 4096 | 0.9 | snapshot | 192 | 102.900 | 127.800 | 261.400 | 291.800 | 9,266.409 | 77.220 | 3686/0 |
| 4096 | 0.9 | open rejection | 192 | 102.900 | 188.300 | 265.400 | 342.700 | 8,903.192 | 74.193 | 3686/0 |
| 4096 | 0.9 | half-open grant | 192 | 102.800 | 148.500 | 214.800 | 318.900 | 9,161.485 | 71.574 | 3686/0 |
| 4096 | 0.9 | occupied rejection | 192 | 102.800 | 138.500 | 236.100 | 263.300 | 9,140.724 | 147.585 | 3686/1 |
| 4096 | 0.9 | started finalization | 192 | 103.400 | 114.800 | 152.800 | 250.200 | 9,384.118 | 0.000 | 3686/0 |
| 4096 | 0.9 | capacity bypass | 192 | 142.300 | 156.200 | 303.800 | 436.600 | 6,751.007 | 56.258 | 3686/4096 |
| 4096 | 0.9 | multi-organization churn | 192 | 267.000 | 355.600 | 469.100 | 479.600 | 3,620.776 | 90.519 | 3758/0 |
| 4096 | 0.9 | retention sweep | 3 | 317.400 | 318.000 | 318.000 | 318.000 | 3,157.895 | — | 0/0 |
| 4096 | 1 | closed grant | 192 | 111.500 | 116.700 | 130.900 | 151.100 | 8,910.629 | 143.870 | 4096/0 |
| 4096 | 1 | success observation | 192 | 111.200 | 117.200 | 140.200 | 146.600 | 8,914.601 | 148.577 | 4096/0 |
| 4096 | 1 | snapshot | 192 | 111.400 | 117.000 | 121.200 | 162.300 | 8,908.851 | 148.481 | 4096/0 |
| 4096 | 1 | open rejection | 192 | 111.100 | 120.500 | 311.800 | 321.700 | 8,611.680 | 139.043 | 4096/0 |
| 4096 | 1 | half-open grant | 192 | 112.000 | 118.200 | 136.900 | 170.500 | 8,834.288 | 211.655 | 4096/0 |
| 4096 | 1 | occupied rejection | 192 | 111.500 | 128.400 | 162.600 | 183.500 | 8,722.911 | 145.382 | 4096/1 |
| 4096 | 1 | started finalization | 192 | 112.200 | 122.500 | 284.000 | 305.800 | 8,639.814 | 211.495 | 4096/0 |
| 4096 | 1 | capacity bypass | 192 | 150.700 | 177.100 | 409.100 | 416.200 | 6,335.609 | 155.090 | 4096/4096 |
| 4096 | 1 | multi-organization churn | 192 | 313.400 | 427.400 | 701.700 | 707.500 | 2,961.551 | 72.496 | 4096/0 |
| 4096 | 1 | retention sweep | 3 | 1,053.800 | 1,096.100 | 1,096.100 | 1,096.100 | 940.557 | — | 0/0 |

Admission and snapshot can scan the pending tickets and entries. Creating a subject adds an entries scan for tenant size and eligible CLOSED eviction. Work is bounded by both caps and grows with occupancy. GC, scheduling and CPU accounting affect the tail. Event-loop delay maxima in the deliberately synchronous saturation processes were 9,143.583, 9,135.194, 8,900.313 ms. Worker measurements use loopback at concurrency one. There is no approved numerical performance threshold. Production capacity and SLA acceptance remain open.
