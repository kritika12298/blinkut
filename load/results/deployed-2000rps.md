# Load test result

Target: https://34-100-141-153.sslip.io, 2026-12-24T20:16:30.009Z
Shape: 1200 reserve/s and 800 browse/s held for 25 s, 400 users, 500 units of one product at one store

| Measure | Value |
|---|---|
| Requests | 53965 |
| Average requests per second over the 33 s run | 1635 |
| Error rate (anything but 200, 201, 409, 429) | 0.000% |
| **Oversold units** | **0** |
| Units in stock / won / confirmed sold | 500 / 531 / 500 |
| Sold out (409) | 27019 |
| Asked to retry (429) | 4154 |
| Orders confirmed / failed payment / unfinished | 500 / 31 / 0 |
| Iterations k6 could not start in time | 5710 |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | 591.7 | 1251.1 | 2332.1 |
| Browse | 220.1 | 1093.0 | 1454.4 |
| Checkout | 950.3 | 1613.4 | 1822.5 |
| Checkout to confirmed | 3357.5 | 4989.7 | 5734.6 |
