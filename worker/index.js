/**
 * MOEX Paper Portfolio API — Cloudflare Worker
 *
 * Required bindings/secrets:
 *   D1 database binding: DB -> moex-paper-portfolio-db
 *   Worker secret: MOEX_INGEST_TOKEN (same value as GitHub Actions secret)
 *
 * Public read endpoints:
 *   GET /api/health
 *   GET /api/portfolio
 *   GET /api/trades?limit=50
 *   GET /api/quote?ticker=SBER
 *
 * Internal ingestion endpoint (GitHub Actions only):
 *   POST /api/internal/moex-snapshot
 *   Authorization: Bearer <MOEX_INGEST_TOKEN>
 *
 * MOEX is not fetched directly by this Worker because the current Cloudflare
 * outbound TLS trust chain rejects MOEX's certificate chain. GitHub Actions
 * fetches MOEX with the official NCA certificates and posts validated quotes.
 */

const ALLOWED_ORIGINS = new Set([
  "https://nightfirefly999.github.io",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
]);

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const headers = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
  if (ALLOWED_ORIGINS.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function jsonResponse(request, data, status = 200) {
  const headers = new Headers(corsHeaders(request));
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(data), { status, headers });
}

function errorResponse(request, message, status = 400) {
  return jsonResponse(request, { ok: false, error: message }, status);
}

function constantTimeEqual(left, right) {
  const a = new TextEncoder().encode(String(left));
  const b = new TextEncoder().encode(String(right));
  let diff = a.length ^ b.length;
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i += 1) {
    diff |= (a[i] || 0) ^ (b[i] || 0);
  }
  return diff === 0;
}

function blockToObject(block) {
  if (!block || !Array.isArray(block.columns) || !Array.isArray(block.data) || !block.data.length) {
    return null;
  }
  const row = block.data[0];
  return Object.fromEntries(block.columns.map((column, index) => [column, row[index]]));
}

async function getHealth(request, env) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);

  const state = await env.DB
    .prepare("SELECT id, portfolio_name, initial_cash, cash_balance FROM portfolio_state WHERE id = 1")
    .first();
  if (!state) return errorResponse(request, "Таблица portfolio_state пуста. Проверьте выполнение schema.sql.", 503);

  const [positions, trades, participants, quotes] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS count FROM positions").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM trades").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM participants").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM market_quotes").first(),
  ]);

  return jsonResponse(request, {
    ok: true,
    service: "moex-paper-portfolio-api",
    database_connected: true,
    schema_ready: true,
    quote_ingestion_configured: Boolean(env.MOEX_INGEST_TOKEN),
    portfolio: state.portfolio_name,
    initial_cash: Number(state.initial_cash),
    cash_balance: Number(state.cash_balance),
    table_counts: {
      positions: Number(positions?.count || 0),
      trades: Number(trades?.count || 0),
      participants: Number(participants?.count || 0),
      market_quotes: Number(quotes?.count || 0),
    },
    note: "Котировки поступают в D1 через защищённый endpoint из GitHub Actions. Покупки/продажи пока не включены.",
  });
}

async function getPortfolio(request, env) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);

  const state = await env.DB
    .prepare("SELECT portfolio_name, initial_cash, cash_balance, updated_at FROM portfolio_state WHERE id = 1")
    .first();
  if (!state) return errorResponse(request, "Начальное состояние портфеля не найдено.", 503);

  const { results = [] } = await env.DB.prepare(`
    SELECT p.ticker, p.company_name, p.quantity_shares, p.average_cost, p.updated_at,
           q.last_price, q.quote_time, q.trading_date, q.fetched_at
    FROM positions AS p
    LEFT JOIN market_quotes AS q ON q.ticker = p.ticker
    ORDER BY p.ticker ASC
  `).all();

  const positions = results.map((row) => {
    const quantity = Number(row.quantity_shares);
    const averageCost = Number(row.average_cost);
    const lastPrice = row.last_price == null ? null : Number(row.last_price);
    const priced = Number.isFinite(lastPrice) && lastPrice > 0;
    return {
      ticker: row.ticker,
      company_name: row.company_name,
      quantity_shares: quantity,
      average_cost: averageCost,
      last_price: priced ? lastPrice : null,
      market_value: priced ? quantity * lastPrice : null,
      unrealized_profit: priced ? quantity * (lastPrice - averageCost) : null,
      quote_time: row.quote_time,
      quote_trading_date: row.trading_date,
      quote_fetched_at: row.fetched_at,
      updated_at: row.updated_at,
      valuation_available: priced,
    };
  });

  const cash = Number(state.cash_balance);
  const initialCash = Number(state.initial_cash);
  const marketValue = positions.reduce((sum, item) => sum + (item.market_value ?? 0), 0);
  const unrealizedProfit = positions.reduce((sum, item) => sum + (item.unrealized_profit ?? 0), 0);
  const valuationComplete = positions.every((item) => item.valuation_available);
  const estimatedTotalValue = cash + marketValue;

  return jsonResponse(request, {
    ok: true,
    portfolio_name: state.portfolio_name,
    currency: "RUB",
    initial_cash: initialCash,
    cash_balance: cash,
    market_value: marketValue,
    estimated_total_value: estimatedTotalValue,
    unrealized_profit: unrealizedProfit,
    return_percent: valuationComplete && initialCash > 0
      ? ((estimatedTotalValue / initialCash) - 1) * 100
      : null,
    valuation_complete: valuationComplete,
    unpriced_positions: positions.filter((item) => !item.valuation_available).length,
    positions,
    updated_at: state.updated_at,
    calculation_note: "Оценка учитывает только акции с последней загруженной котировкой MOEX; комиссии и дивиденды пока не учитываются.",
  });
}

async function getTrades(request, env, url) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);

  const rawLimit = Number(url.searchParams.get("limit") || 50);
  const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;
  const ticker = (url.searchParams.get("ticker") || "").trim().toUpperCase();

  let statement;
  if (ticker) {
    if (!/^[A-Z0-9._-]{1,20}$/.test(ticker)) return errorResponse(request, "Некорректный тикер.");
    statement = env.DB.prepare(`
      SELECT id, display_name, side, ticker, company_name, quantity_shares,
             lot_size, price_per_share, gross_amount, commission, quote_time, created_at
      FROM trades WHERE ticker = ? ORDER BY id DESC LIMIT ?
    `).bind(ticker, limit);
  } else {
    statement = env.DB.prepare(`
      SELECT id, display_name, side, ticker, company_name, quantity_shares,
             lot_size, price_per_share, gross_amount, commission, quote_time, created_at
      FROM trades ORDER BY id DESC LIMIT ?
    `).bind(limit);
  }

  const { results = [] } = await statement.all();
  return jsonResponse(request, {
    ok: true,
    count: results.length,
    trades: results.map((row) => ({
      id: Number(row.id),
      participant: row.display_name,
      side: row.side,
      ticker: row.ticker,
      company_name: row.company_name,
      quantity_shares: Number(row.quantity_shares),
      lot_size: Number(row.lot_size),
      price_per_share: Number(row.price_per_share),
      gross_amount: Number(row.gross_amount),
      commission: Number(row.commission),
      quote_time: row.quote_time,
      created_at: row.created_at,
    })),
  });
}

async function getQuotes(request, env, url) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);

  const rawLimit = Number(url.searchParams.get("limit") || 100);
  const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 500) : 100;
  const { results = [] } = await env.DB.prepare(`
    SELECT ticker, company_name, last_price, quote_time, trading_date, fetched_at, source
    FROM market_quotes
    WHERE last_price IS NOT NULL AND last_price > 0
    ORDER BY ticker ASC
    LIMIT ?
  `).bind(limit).all();

  const now = Date.now();
  const quotes = results.map((row) => {
    const fetchedMs = Date.parse(row.fetched_at);
    const ageSeconds = Number.isFinite(fetchedMs)
      ? Math.max(0, Math.floor((now - fetchedMs) / 1000))
      : null;
    return {
      ticker: row.ticker,
      company_name: row.company_name,
      last_price: Number(row.last_price),
      quote_time: row.quote_time,
      trading_date: row.trading_date,
      fetched_at: row.fetched_at,
      age_seconds: ageSeconds,
      stale: ageSeconds == null ? true : ageSeconds > 1800,
      source: row.source,
    };
  });

  return jsonResponse(request, {
    ok: true,
    count: quotes.length,
    quotes,
    source: "Cloudflare D1 · MOEX ISS snapshots",
  });
}

async function getQuote(request, env, url) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);

  const ticker = (url.searchParams.get("ticker") || "").trim().toUpperCase();
  if (!/^[A-Z0-9._-]{1,20}$/.test(ticker)) {
    return errorResponse(request, "Укажите корректный тикер, например ?ticker=SBER.");
  }

  const row = await env.DB.prepare(`
    SELECT ticker, company_name, last_price, quote_time, trading_date, fetched_at, source
    FROM market_quotes WHERE ticker = ?
  `).bind(ticker).first();

  if (!row || row.last_price == null || Number(row.last_price) <= 0) {
    return errorResponse(request, `Котировка ${ticker} ещё не загружена. Запустите синхронизацию MOEX ISS через GitHub Actions.`, 404);
  }

  const fetchedMs = Date.parse(row.fetched_at);
  const ageSeconds = Number.isFinite(fetchedMs) ? Math.max(0, Math.floor((Date.now() - fetchedMs) / 1000)) : null;
  return jsonResponse(request, {
    ok: true,
    cached: true,
    ticker: row.ticker,
    company_name: row.company_name,
    last_price: Number(row.last_price),
    quote_time: row.quote_time,
    trading_date: row.trading_date,
    fetched_at: row.fetched_at,
    age_seconds: ageSeconds,
    stale: ageSeconds == null ? true : ageSeconds > 1800,
    source: row.source,
  });
}

async function ingestMoexSnapshot(request, env) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);
  if (!env.MOEX_INGEST_TOKEN) {
    return errorResponse(request, "Секрет MOEX_INGEST_TOKEN не настроен в Worker.", 503);
  }

  const authHeader = request.headers.get("Authorization") || "";
  const suppliedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!constantTimeEqual(suppliedToken, env.MOEX_INGEST_TOKEN)) {
    return errorResponse(request, "Недействительный токен синхронизации.", 401);
  }

  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > 128 * 1024) return errorResponse(request, "Размер пакета превышает 128 КБ.", 413);

  let payload;
  try {
    payload = await request.json();
  } catch {
    return errorResponse(request, "Тело запроса должно быть корректным JSON.", 400);
  }

  if (!payload || !Array.isArray(payload.quotes) || payload.quotes.length < 1 || payload.quotes.length > 100) {
    return errorResponse(request, "Ожидается массив quotes от 1 до 100 котировок.", 400);
  }

  const unique = new Map();
  for (const item of payload.quotes) {
    const ticker = String(item?.ticker || "").trim().toUpperCase();
    const companyName = String(item?.company_name || ticker).trim().slice(0, 120);
    const lastPrice = Number(item?.last_price);
    const quoteTime = item?.quote_time == null ? null : String(item.quote_time).slice(0, 40);
    const tradingDate = item?.trading_date == null ? null : String(item.trading_date).slice(0, 20);

    if (!/^[A-Z0-9._-]{1,20}$/.test(ticker)) {
      return errorResponse(request, `Некорректный тикер в пакете: ${ticker || "пустое значение"}.`, 400);
    }
    if (!companyName || !Number.isFinite(lastPrice) || lastPrice <= 0 || lastPrice > 1_000_000_000) {
      return errorResponse(request, `Некорректная цена или название для ${ticker}.`, 400);
    }
    if (tradingDate && !/^\d{4}-\d{2}-\d{2}$/.test(tradingDate)) {
      return errorResponse(request, `Некорректная дата торгов для ${ticker}.`, 400);
    }

    unique.set(ticker, { ticker, companyName, lastPrice, quoteTime, tradingDate });
  }

  const statements = [...unique.values()].map((quote) => env.DB.prepare(`
    INSERT INTO market_quotes
      (ticker, company_name, last_price, quote_time, trading_date, fetched_at, source)
    VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'MOEX ISS')
    ON CONFLICT(ticker) DO UPDATE SET
      company_name = excluded.company_name,
      last_price = excluded.last_price,
      quote_time = excluded.quote_time,
      trading_date = excluded.trading_date,
      fetched_at = excluded.fetched_at,
      source = excluded.source
  `).bind(quote.ticker, quote.companyName, quote.lastPrice, quote.quoteTime, quote.tradingDate));

  // D1 batch executes the quote upserts as one transactional batch.
  await env.DB.batch(statements);

  return jsonResponse(request, {
    ok: true,
    saved: unique.size,
    tickers: [...unique.keys()],
    source: "MOEX ISS",
    received_at: new Date().toISOString(),
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    try {
      if (url.pathname === "/api/internal/moex-snapshot") {
        if (method !== "POST") return errorResponse(request, "Для этого маршрута требуется POST.", 405);
        return await ingestMoexSnapshot(request, env);
      }

      if (method !== "GET") {
        return errorResponse(request, "Метод не поддерживается.", 405);
      }

      if (url.pathname === "/" || url.pathname === "/api") {
        return jsonResponse(request, {
          ok: true,
          service: "MOEX Paper Portfolio API",
          version: "0.3.0",
          endpoints: [
            "/api/health",
            "/api/portfolio",
            "/api/trades",
            "/api/quotes",
            "/api/quote?ticker=SBER",
            "POST /api/internal/moex-snapshot (protected)",
          ],
        });
      }
      if (url.pathname === "/api/health") return await getHealth(request, env);
      if (url.pathname === "/api/portfolio") return await getPortfolio(request, env);
      if (url.pathname === "/api/trades") return await getTrades(request, env, url);
      if (url.pathname === "/api/quotes") return await getQuotes(request, env, url);
      if (url.pathname === "/api/quote") return await getQuote(request, env, url);
      return errorResponse(request, "Маршрут не найден.", 404);
    } catch (error) {
      console.error("MOEX Paper Portfolio Worker error:", error);
      return errorResponse(request, "Внутренняя ошибка API. Проверьте логи Worker в Cloudflare.", 500);
    }
  },
};
