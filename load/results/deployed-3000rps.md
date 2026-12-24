# Load test result

Target: https://34-100-141-153.sslip.io, 2026-12-24T19:17:51.265Z
Shape: 1800 reserve/s and 1200 browse/s held for 25 s, 400 users, 500 units of one product at one store

| Measure | Value |
|---|---|
| Requests | 55865 |
| Average requests per second over the 33 s run | 1693 |
| Error rate (anything but 200, 201, 409, 429) | 0.000% |
| **Oversold units** | **0** |
| Units in stock / won / confirmed sold | 500 / 519 / 500 |
| Sold out (409) | 35435 |
| Asked to retry (429) | 0 |
| Orders confirmed / failed payment / unfinished | 500 / 19 / 0 |
| Iterations k6 could not start in time | 32972 |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | 413.5 | 11895.8 | 18024.9 |
| Browse | 433.9 | 12627.1 | 18009.3 |
| Checkout | 1198.1 | 2098.8 | 2629.9 |
| Checkout to confirmed | 3571.0 | 6711.3 | 8532.1 |
