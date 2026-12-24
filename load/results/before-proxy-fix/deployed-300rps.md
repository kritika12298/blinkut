# Load test result

Target: https://34-100-141-153.sslip.io, 2026-12-24T19:07:31.374Z
Shape: 180 reserve/s and 120 browse/s held for 25 s, 400 users, 500 units of one product at one store

| Measure | Value |
|---|---|
| Requests | 10191 |
| Average requests per second over the 33 s run | 309 |
| Error rate (anything but 200, 201, 409, 429) | 0.000% |
| **Oversold units** | **0** |
| Units in stock / won / confirmed sold | 500 / 524 / 500 |
| Sold out (409) | 4740 |
| Asked to retry (429) | 0 |
| Orders confirmed / failed payment / unfinished | 500 / 24 / 0 |
| Iterations k6 could not start in time | 0 |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | 39.5 | 429.5 | 639.3 |
| Browse | 36.4 | 237.1 | 450.5 |
| Checkout | 435.0 | 919.0 | 1119.4 |
| Checkout to confirmed | 2850.0 | 3515.0 | 4309.0 |
