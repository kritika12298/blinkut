# Load test result

Target: https://34-100-141-153.sslip.io, 2026-12-24T20:20:55.406Z
Shape: 600 reserve/s and 400 browse/s held for 25 s, 400 users, 500 units of one product at one store

| Measure | Value |
|---|---|
| Requests | 30429 |
| Average requests per second over the 33 s run | 922 |
| Error rate (anything but 200, 201, 409, 429) | 0.000% |
| **Oversold units** | **0** |
| Units in stock / won / confirmed sold | 500 / 523 / 500 |
| Sold out (409) | 16905 |
| Asked to retry (429) | 0 |
| Orders confirmed / failed payment / unfinished | 500 / 23 / 0 |
| Iterations k6 could not start in time | 199 |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | 11.4 | 930.6 | 1133.3 |
| Browse | 4.9 | 347.2 | 749.6 |
| Checkout | 546.2 | 1183.5 | 1481.1 |
| Checkout to confirmed | 3018.0 | 3837.2 | 4768.9 |
