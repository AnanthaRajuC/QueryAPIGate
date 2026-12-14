# Query steps on postgres (2026-12-14)

`benchmarks/steps.py --dialect postgres`: queryapigate 0.59.0 (git 9365e27), Python 3.12.3, x86_64, power profile `performance`; gunicorn (1 gthread worker) on CPUs 0-3, the client on 8-9. 300 timed submits per cell after 30 warm-up, one after another.

| N contacts | Variant | HTTP calls | p50 ms | p95 ms | p99 ms | Submits/s | vs. steps, batched |
|---|---|---|---|---|---|---|---|
| 2 | steps_batched | 1 | 1.72 | 2.20 | 3.29 | 555 | 1.00x |
| 2 | steps_one_by_one | 1 | 1.67 | 1.89 | 2.16 | 590 | 0.97x |
| 2 | cte | 1 | 1.61 | 1.94 | 2.25 | 599 | 0.93x |
| 2 | separate_calls | 4 | 6.28 | 7.40 | 8.28 | 159 | 3.64x |
| 10 | steps_batched | 1 | 1.85 | 2.09 | 2.45 | 534 | 1.00x |
| 10 | steps_one_by_one | 1 | 2.22 | 2.46 | 3.14 | 444 | 1.20x |
| 10 | cte | 1 | 1.86 | 2.18 | 2.70 | 527 | 1.01x |
| 10 | separate_calls | 12 | 20.81 | 23.30 | 27.24 | 48 | 11.24x |
| 100 | steps_batched | 1 | 3.75 | 4.57 | 5.89 | 253 | 1.00x |
| 100 | steps_one_by_one | 1 | 7.87 | 8.52 | 9.19 | 126 | 2.10x |
| 100 | cte | 1 | 2.27 | 2.46 | 2.55 | 438 | 0.60x |
| 100 | separate_calls | 102 | 164.63 | 187.77 | 199.85 | 6 | 43.85x |

Rows written: 4080 people and 148080 contacts (expected 4080 and 148080).
