# Query steps on sqlite (2026-12-14)

`benchmarks/steps.py --dialect sqlite`: queryapigate 0.59.0 (git 9365e27), Python 3.12.3, x86_64, power profile `performance`; gunicorn (1 gthread worker) on CPUs 0-3, the client on 8-9. 300 timed submits per cell after 30 warm-up, one after another.

| N contacts | Variant | HTTP calls | p50 ms | p95 ms | p99 ms | Submits/s | vs. steps, batched |
|---|---|---|---|---|---|---|---|
| 2 | steps_batched | 1 | 2.65 | 2.99 | 3.16 | 375 | 1.00x |
| 2 | steps_one_by_one | 1 | 2.71 | 3.24 | 4.05 | 356 | 1.02x |
| 2 | separate_calls | 4 | 8.50 | 9.53 | 12.40 | 115 | 3.21x |
| 10 | steps_batched | 1 | 2.70 | 3.44 | 4.26 | 356 | 1.00x |
| 10 | steps_one_by_one | 1 | 2.70 | 3.17 | 3.41 | 360 | 1.00x |
| 10 | separate_calls | 12 | 27.82 | 31.40 | 35.82 | 35 | 10.30x |
| 100 | steps_batched | 1 | 4.23 | 4.96 | 8.09 | 227 | 1.00x |
| 100 | steps_one_by_one | 1 | 5.14 | 5.73 | 6.37 | 193 | 1.22x |
| 100 | separate_calls | 102 | 253.47 | 268.44 | 285.29 | 4 | 59.98x |

Rows written: 3060 people and 111060 contacts (expected 3060 and 111060).
