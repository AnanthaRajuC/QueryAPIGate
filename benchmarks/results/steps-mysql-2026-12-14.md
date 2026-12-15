# Query steps on mysql (2026-12-14)

`benchmarks/steps.py --dialect mysql`: queryapigate 0.59.0 (git 9365e27), Python 3.12.3, x86_64, power profile `performance`; gunicorn (1 gthread worker) on CPUs 0-3, the client on 8-9. 300 timed submits per cell after 30 warm-up, one after another.

| N contacts | Variant | HTTP calls | p50 ms | p95 ms | p99 ms | Submits/s | vs. steps, batched |
|---|---|---|---|---|---|---|---|
| 2 | steps_batched | 1 | 2.57 | 3.18 | 4.62 | 373 | 1.00x |
| 2 | steps_one_by_one | 1 | 2.68 | 3.31 | 4.54 | 362 | 1.04x |
| 2 | separate_calls | 4 | 7.86 | 9.48 | 10.93 | 122 | 3.06x |
| 10 | steps_batched | 1 | 2.83 | 3.51 | 4.87 | 334 | 1.00x |
| 10 | steps_one_by_one | 1 | 3.31 | 4.03 | 4.72 | 292 | 1.17x |
| 10 | separate_calls | 12 | 26.23 | 31.81 | 35.36 | 37 | 9.28x |
| 100 | steps_batched | 1 | 5.18 | 6.38 | 7.78 | 185 | 1.00x |
| 100 | steps_one_by_one | 1 | 10.19 | 11.47 | 12.20 | 97 | 1.97x |
| 100 | separate_calls | 102 | 223.73 | 252.34 | 263.90 | 4 | 43.22x |

Rows written: 3060 people and 111060 contacts (expected 3060 and 111060).
