# Load test result

Target: https://34-100-141-153.sslip.io, 2026-12-24T20:17:19.300Z
Shape: 1800 reserve/s and 1200 browse/s held for 25 s, 400 users, 500 units of one product at one store

| Measure | Value |
|---|---|
| Requests | 67850 |
| Average requests per second over the 33 s run | 2056 |
| Error rate (anything but 200, 201, 409, 429) | 0.000% |
| **Oversold units** | **0** |
| Units in stock / won / confirmed sold | 500 / 523 / 500 |
| Sold out (409) | 10824 |
| Asked to retry (429) | 30717 |
| Orders confirmed / failed payment / unfinished | 500 / 23 / 0 |
| Iterations k6 could not start in time | 20986 |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | 239.2 | 1760.6 | 2784.5 |
| Browse | 912.0 | 2334.6 | 2900.8 |
| Checkout | 1883.4 | 3360.6 | 4065.7 |
| Checkout to confirmed | 4717.5 | 6560.7 | 7729.5 |
