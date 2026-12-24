# Load test result

First run, about 2 minutes after the server restarted.

Target: https://34-100-141-153.sslip.io, 2026-12-24T20:15:40.719Z
Shape: 600 reserve/s and 400 browse/s held for 25 s, 400 users, 500 units of one product at one store

| Measure | Value |
|---|---|
| Requests | 28962 |
| Average requests per second over the 33 s run | 878 |
| Error rate (anything but 200, 201, 409, 429) | 0.000% |
| **Oversold units** | **0** |
| Units in stock / won / confirmed sold | 500 / 526 / 500 |
| Sold out (409) | 15128 |
| Asked to retry (429) | 914 |
| Orders confirmed / failed payment / unfinished | 500 / 26 / 0 |
| Iterations k6 could not start in time | 1574 |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | 20.7 | 2034.6 | 2870.9 |
| Browse | 9.8 | 1039.6 | 1576.8 |
| Checkout | 942.4 | 1731.9 | 4960.7 |
| Checkout to confirmed | 3396.5 | 5778.5 | 7056.3 |
