# Load test result

Target: http://127.0.0.1:8080, 2026-12-23T07:00:27.722Z
Shape: 4800 reserve/s and 3200 browse/s held for 8 s, 400 users, 500 units of one product at one store

| Measure | Value |
|---|---|
| Requests | 99357 |
| Average requests per second over the 16 s run | 6210 |
| Error rate (anything but 200, 201, 409, 429) | 0.000% |
| **Oversold units** | **0** |
| Units in stock / won / confirmed sold | 500 / 521 / 500 |
| Sold out (409) | 31878 |
| Asked to retry (429) | 26400 |
| Orders confirmed / failed payment / unfinished | 500 / 21 / 0 |
| Iterations k6 could not start in time | 0 |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | 0.4 | 0.8 | 1.6 |
| Browse | 0.1 | 0.2 | 0.7 |
| Checkout | 1.0 | 2.7 | 4.2 |
| Checkout to confirmed | 2001.0 | 3002.1 | 4002.0 |
