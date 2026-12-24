# Load test result

Target: https://34-100-141-153.sslip.io, 2026-12-24T19:16:55.731Z
Shape: 1200 reserve/s and 800 browse/s held for 25 s, 400 users, 500 units of one product at one store

| Measure | Value |
|---|---|
| Requests | 54959 |
| Average requests per second over the 33 s run | 1665 |
| Error rate (anything but 200, 201, 409, 429) | 0.000% |
| **Oversold units** | **0** |
| Units in stock / won / confirmed sold | 500 / 524 / 500 |
| Sold out (409) | 31877 |
| Asked to retry (429) | 0 |
| Orders confirmed / failed payment / unfinished | 500 / 24 / 0 |
| Iterations k6 could not start in time | 4675 |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | 164.1 | 1190.2 | 4903.4 |
| Browse | 97.7 | 1189.8 | 4915.7 |
| Checkout | 962.9 | 1807.1 | 1837.9 |
| Checkout to confirmed | 3155.0 | 5889.4 | 6819.0 |
