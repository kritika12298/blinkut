# Deploy

## A virtual machine with Docker (recommended for the load test)

4 vCPUs and 8 GB is a sensible start. One container per service, plus Postgres and Redis.

```bash
cp .env.production.example .env   # then fill in the secrets
docker compose up -d --build
curl localhost:8080/health
```

Put a TLS proxy such as Caddy in front of port 8080, and keep every other port closed.

## Render

[render.yaml](../render.yaml) runs all services in one container with managed Postgres and Redis: in Render, choose New > Blueprint and pick the repository. These are paid plans, and a one-CPU instance will not reach 3,000 requests/s.

## Any other container host

Build the Dockerfile, and set `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `INTERNAL_TOKEN`, `ADMIN_TOKEN`, `WEBHOOK_SECRET` and `EVAL_MODE=true`. The container listens on `PORT`.

- Use a direct Postgres connection, not a transaction-mode pooler.
- Redis must not evict keys (`noeviction`).
- In production mode the services refuse to start with the development secrets.

## After deploying

```bash
k6 run -e BASE_URL=https://your-app -e PEAK_RPS=300 -e OUT=load/results/deployed-300rps.md load/flash-sale.js
```

Raise `PEAK_RPS` step by step, and commit the reports. Run k6 from another machine in the same region.
Turn `EVAL_MODE` off once the evaluation is over: while it is on, anyone can reset stock.
