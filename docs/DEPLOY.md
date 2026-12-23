# Deploy

## A virtual machine with Docker (recommended for the load test)

Ubuntu 24.04 with 4 vCPUs and 8 GB is a sensible start. Open ports 22, 80 and 443 in the provider's firewall. Then, on the server:

```bash
git clone https://github.com/kritika12298/blinkut.git && cd blinkut && bash scripts/deploy.sh
```

[deploy.sh](../scripts/deploy.sh) installs Docker if it is missing, writes `.env` with fresh random secrets, starts one container per service plus Postgres, Redis and Caddy, and prints the live URL. With no domain of your own it uses `<ip>.sslip.io`, a public DNS name that points at the server's address, so HTTPS still works. To use a domain, point it at the server and run `SITE_ADDRESS=shop.example.com bash scripts/deploy.sh`.

Running it again after `git pull` updates the deployment and keeps `.env` and the data.

## Render

[render.yaml](../render.yaml) runs all services in one container with managed Postgres and Redis: in Render, choose New > Blueprint and pick the repository. These are paid plans, and a one-CPU instance will not reach 3,000 requests/s.

## Any other container host

Build the Dockerfile, and set `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `INTERNAL_TOKEN`, `ADMIN_TOKEN`, `WEBHOOK_SECRET` and `EVAL_MODE=true`. The container listens on `PORT`.

- Use a direct Postgres connection, not a transaction-mode pooler.
- Redis must not evict keys (`noeviction`).
- In production mode the services refuse to start with the development secrets.

## After deploying

Check every test hook, then the load:

```bash
node scripts/smoke.ts https://your-app
k6 run -e BASE_URL=https://your-app -e PEAK_RPS=300 -e OUT=load/results/deployed-300rps.md load/flash-sale.js
```

Raise `PEAK_RPS` step by step, and commit the reports. Run k6 from another machine in the same region.
Turn `EVAL_MODE` off once the evaluation is over: while it is on, anyone can reset stock.
