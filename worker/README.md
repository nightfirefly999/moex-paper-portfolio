# MOEX Paper Portfolio — Cloudflare Worker API

Public read API for a shared educational portfolio. All trades are virtual; no broker or real-money execution is connected.

## Required bindings and secrets

- D1 binding: `DB` → `moex-paper-portfolio-db`
- Worker secret: `MOEX_INGEST_TOKEN` (same value as the GitHub Actions repository secret)

## Endpoints

- `GET /api/health` — checks the D1 connection, schema and row counts.
- `GET /api/portfolio` — returns the shared cash balance, aggregate positions and portfolio valuation.
- `GET /api/trades?limit=50` — returns recent public trade rows without exposing Telegram numeric IDs.
- `GET /api/quotes?limit=100` — returns all cached MOEX ISS quote snapshots stored in D1.
- `GET /api/quote?ticker=SBER` — returns one cached quote from D1.
- `POST /api/internal/moex-snapshot` — protected ingestion endpoint for GitHub Actions; requires `Authorization: Bearer <MOEX_INGEST_TOKEN>`.

## Data flow

1. GitHub Actions fetches MOEX ISS data using the official Russian NCA certificates configured in the workflow.
2. GitHub Actions validates each quote and posts the snapshot to the protected Worker endpoint.
3. The Worker upserts the quotes into D1 table `market_quotes`.
4. GitHub Pages reads the shared snapshot through the public `/api/quotes` and `/api/quote` endpoints.

The Worker does not fetch MOEX directly. This avoids the outbound TLS trust-chain issue encountered in the Cloudflare Worker runtime. TLS verification remains enabled in GitHub Actions.

## CORS

The Worker allows browser reads from `https://nightfirefly999.github.io` and local development origins. Add another exact origin to `ALLOWED_ORIGINS` only when required.

## Deployment

Cloudflare Workers Builds deploys from this `worker/` directory using `wrangler.jsonc`. The configuration binds the existing D1 database. Keep `MOEX_INGEST_TOKEN` in Cloudflare Worker Secrets; never commit it to GitHub.

## Important market-data notice

MOEX ISS being publicly reachable does not itself establish permission to redistribute exchange information on a public website or through a public bot. Confirm MOEX's current information-use and public-display terms before public launch.
