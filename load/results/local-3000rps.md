# Load test result

Target: http://127.0.0.1:8080, 2026-12-23T07:00:04.625Z
Shape: 1800 reserve/s and 1200 browse/s held for 25 s, 400 users, 500 units of one product at one store

| Measure | Value |
|---|---|
| Requests | 89089 |
| Average requests per second over the 33 s run | 2700 |
| Error rate (anything but 200, 201, 409, 429) | 0.000% |
| **Oversold units** | **0** |
| Units in stock / won / confirmed sold | 500 / 529 / 500 |
| Sold out (409) | 52120 |
| Asked to retry (429) | 0 |
| Orders confirmed / failed payment / unfinished | 500 / 29 / 0 |
| Iterations k6 could not start in time | 0 |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | 0.5 | 0.8 | 1.6 |
| Browse | 0.1 | 0.2 | 0.5 |
| Checkout | 1.1 | 2.4 | 5.4 |
| Checkout to confirmed | 1003.0 | 2065.3 | 3003.0 |
