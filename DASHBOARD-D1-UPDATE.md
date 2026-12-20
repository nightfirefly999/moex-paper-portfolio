# Dashboard D1 integration — v0.3

Upload/replace these files in the GitHub repository on branch `main`:

1. `worker/index.js` — adds `GET /api/quotes` and bumps API version to `0.3.0`.
2. `index.html` — reads quotes, portfolio totals, positions and trade journal from the Cloudflare Worker API. Latest quote prices shown in the instrument panel come from the D1 cache; MOEX ISS in-browser calls remain for instrument search, candle history and dividend-event lookup.
3. `worker/README.md` — documents the updated architecture and endpoints.

The Worker is deployed from the `worker/` directory via Cloudflare Workers Builds. Committing `worker/index.js` should trigger a Worker deployment. Committing the root `index.html` should trigger GitHub Pages deployment.

Do not change the D1 database ID, the `DB` binding, or the `MOEX_INGEST_TOKEN` secret. Do not put secret values in GitHub files.

After deployment, verify:

- `GET https://moex-paper-portfolio-api.nightfirefly999.workers.dev/` reports version `0.3.0`.
- `GET https://moex-paper-portfolio-api.nightfirefly999.workers.dev/api/quotes` returns five quotes.
- `GET https://moex-paper-portfolio-api.nightfirefly999.workers.dev/api/health` still reports `market_quotes: 5`.
- Open `https://nightfirefly999.github.io/moex-paper-portfolio/` and verify the quote table and portfolio summary load from the D1 API.

Public redistribution notice: MOEX's official public-data page states that displaying exchange information publicly on websites/apps requires an information agreement. Confirm the applicable terms with MOEX before making the market-data display publicly available. See https://www.moex.com/ru/products/publicdata.
