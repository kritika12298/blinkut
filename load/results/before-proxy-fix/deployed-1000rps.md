# Load test result

Target: https://34-100-141-153.sslip.io, 2026-12-24T19:16:01.658Z
Shape: 600 reserve/s and 400 browse/s held for 25 s, 400 users, 500 units of one product at one store

| Measure | Value |
|---|---|
| Requests | 29570 |
| Average requests per second over the 33 s run | 896 |
| Error rate (anything but 200, 201, 409, 429) | 0.000% |
| **Oversold units** | **0** |
| Units in stock / won / confirmed sold | 500 / 531 / 500 |
| Sold out (409) | 16482 |
| Asked to retry (429) | 0 |
| Orders confirmed / failed payment / unfinished | 500 / 31 / 0 |
| Iterations k6 could not start in time | 921 |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | 7.9 | 311.8 | 964.3 |
| Browse | 3.7 | 325.0 | 832.7 |
| Checkout | 489.3 | 1420.2 | 1842.1 |
| Checkout to confirmed | 2650.5 | 4255.1 | 4646.4 |
