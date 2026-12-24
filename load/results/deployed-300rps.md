# Load test result

Target: https://34-100-141-153.sslip.io, 2026-12-24T20:20:13.424Z
Shape: 180 reserve/s and 120 browse/s held for 25 s, 400 users, 500 units of one product at one store

| Measure | Value |
|---|---|
| Requests | 10146 |
| Average requests per second over the 33 s run | 307 |
| Error rate (anything but 200, 201, 409, 429) | 0.000% |
| **Oversold units** | **0** |
| Units in stock / won / confirmed sold | 500 / 518 / 500 |
| Sold out (409) | 4746 |
| Asked to retry (429) | 0 |
| Orders confirmed / failed payment / unfinished | 500 / 18 / 0 |
| Iterations k6 could not start in time | 0 |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | 7.6 | 202.9 | 490.2 |
| Browse | 4.1 | 93.2 | 289.3 |
| Checkout | 77.2 | 449.7 | 574.3 |
| Checkout to confirmed | 2086.5 | 3243.6 | 3606.1 |
