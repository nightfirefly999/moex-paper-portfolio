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
 *   GET /api/dividends?ticker=SBER
 *
 * Internal ingestion endpoint (GitHub Actions only):
 *   POST /api/internal/moex-snapshot
 *   POST /api/internal/moex-dividends (legacy ISS ingestion)
 *   POST /api/internal/company-dividends (official issuer website ingestion)
 *   Authorization: Bearer <MOEX_INGEST_TOKEN>
 *
 * Market quotes are fetched by GitHub Actions from MOEX ISS with the official
 * NCA certificates. Dividend history is fetched by GitHub Actions from public
 * official issuer investor-relations pages; this does not require MOEX DataMCP.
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
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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

function decodeXmlText(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity) => {
      const key = entity.toLowerCase();
      if (key === "amp") return "&";
      if (key === "lt") return "<";
      if (key === "gt") return ">";
      if (key === "quot") return '"';
      if (key === "apos") return "'";
      const code = key.startsWith("#x") ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function readRssTag(item, tag) {
  const match = item.match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)<\\/" + tag + ">", "i"));
  return match ? decodeXmlText(match[1]) : "";
}

async function getMarketNews(request) {
  const diagnosticsRequested = new URL(request.url).searchParams.get("diagnostics") === "1";
  const diagnostics = { rss: [], iss: null };
  const feeds = [
    { url: "https://moex.com/export/news.aspx?cat=100", category: "Новости Московской биржи" },
    { url: "https://www.moex.com/export/news.aspx?cat=101", category: "Главные новости MOEX" },
    { url: "https://www.moex.com/export/news.aspx?cat=102", category: "Итоги торгов MOEX" },
  ];
  const rssResults = await Promise.allSettled(feeds.map(async (feed) => {
    const info = { source: feed.url, status: null, contentType: null, bytes: 0, itemTags: 0, parsed: 0, error: null };
    try {
      const response = await fetch(feed.url, {
        headers: {
          "Accept": "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
          "User-Agent": "Mozilla/5.0 (compatible; MOEXPaperPortfolio/1.0)"
        },
        signal: AbortSignal.timeout(10000),
      });
      info.status = response.status;
      info.contentType = response.headers.get("content-type") || "";
      const xml = await response.text();
      info.bytes = new TextEncoder().encode(xml).length;
      info.itemTags = [...xml.matchAll(/<item(?:\s[^>]*)?>/gi)].length;
      if (!response.ok) throw new Error("HTTP " + response.status);
      const parsedItems = [...xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)].map((match) => {
        const item = match[1];
        const link = readRssTag(item, "link") || readRssTag(item, "guid");
        let safeLink = "";
        try {
          const parsed = new URL(link);
          if (parsed.protocol === "https:" || parsed.protocol === "http:") safeLink = parsed.href;
        } catch {}
        return {
          title: readRssTag(item, "title"),
          description: readRssTag(item, "description").slice(0, 500),
          link: safeLink,
          pubDate: readRssTag(item, "pubDate"),
          category: feed.category
        };
      }).filter((item) => item.title && item.link);
      info.parsed = parsedItems.length;
      diagnostics.rss.push(info);
      return parsedItems;
    } catch (error) {
      info.error = String(error?.message || error).slice(0, 240);
      diagnostics.rss.push(info);
      throw error;
    }
  }));
  let items = rssResults.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  if (!items.length) {
    try {
      const response = await fetch("https://iss.moex.com/iss/sitenews.json?iss.meta=off&limit=50", {
        headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0 (compatible; MOEXPaperPortfolio/1.0)" },
        signal: AbortSignal.timeout(12000),
      });
      const contentType = response.headers.get("content-type") || "";
      const raw = await response.text();
      diagnostics.iss = { status: response.status, contentType, bytes: new TextEncoder().encode(raw).length, error: null, keys: [], blocks: [], parsed: 0 };
      if (!response.ok) throw new Error("HTTP " + response.status);
      const payload = JSON.parse(raw);
      diagnostics.iss.keys = Object.keys(payload || {}).slice(0, 30);
      const blocks = Object.entries(payload || {}).filter(([, value]) =>
        value && Array.isArray(value.columns) && Array.isArray(value.data)
      );
      diagnostics.iss.blocks = blocks.map(([name, value]) => ({ name, columns: value.columns.slice(0, 40), rows: value.data.length }));
      const preferred = payload.sitenews || payload.news;
      const block = preferred && Array.isArray(preferred.columns) && Array.isArray(preferred.data)
        ? preferred
        : (blocks.find(([name]) => /sitenews|news/i.test(name)) || blocks[0] || [null, null])[1];
      if (block) {
        const rows = block.data.map((row) => Object.fromEntries(block.columns.map((column, index) => [column, row[index]])));
        items = rows.map((row) => {
          const title = String(row.title || row.name || row.caption || row.header || "").trim();
          const body = String(row.body || row.description || row.text || row.message || "").replace(/<[^>]*>/g, " ").trim();
          const rawUrl = row.url || row.link || row.href || row.details || (row.id ? "https://www.moex.com/n" + row.id : "");
          let link = "";
          try {
            const parsed = new URL(rawUrl, "https://www.moex.com");
            if (parsed.protocol === "https:" && (parsed.hostname === "moex.com" || parsed.hostname.endsWith(".moex.com"))) link = parsed.href;
          } catch {}
          const date = row.published_at || row.publish_date || row.date || row.created_at || row.modified_at || row.published || "";
          return { title, description: body.slice(0, 500), link, pubDate: date, category: "Новости Московской биржи · ISS" };
        }).filter((item) => item.title && item.link);
      }
      diagnostics.iss.parsed = items.length;
    } catch (error) {
      diagnostics.iss = { ...(diagnostics.iss || {}), error: String(error?.message || error).slice(0, 240) };
      console.error("MOEX news RSS and ISS fallback failed:", error?.message || error);
    }
  }
  const unique = [...new Map(items.map((item) => [item.link, item])).values()]
    .sort((a, b) => (Date.parse(b.pubDate) || 0) - (Date.parse(a.pubDate) || 0)).slice(0, 30);
  if (!unique.length) {
    if (diagnosticsRequested) return jsonResponse(request, { ok: false, error: "Новостные источники не вернули распознанных материалов.", diagnostics }, 502);
    return errorResponse(request, "Новостные сервисы Московской биржи временно не вернули материалы. Попробуйте обновить ленту позднее.", 502);
  }
  const headers = new Headers(corsHeaders(request));
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "public, max-age=300, s-maxage=300");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify({ ok: true, updatedAt: new Date().toISOString(), items: unique }), { status: 200, headers });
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

  const [positions, trades, participants, quotes, sessions, dividendEvents, dividendSync] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS count FROM positions").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM trades").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM participants").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM market_quotes").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM telegram_sessions").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM dividend_events").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM dividend_sync_status").first(),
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
      telegram_sessions: Number(sessions?.count || 0),
      dividend_events: Number(dividendEvents?.count || 0),
      dividend_sync_status: Number(dividendSync?.count || 0),
    },
    dividend_ingestion_configured: Boolean(env.MOEX_INGEST_TOKEN),
    company_dividend_ingestion_configured: Boolean(env.MOEX_INGEST_TOKEN),
    telegram_configured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET),
    note: "Котировки обновляются через защищённый endpoint из GitHub Actions; история дивидендов синхронизируется отдельно. Все операции виртуальные.",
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
  const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 5000) : 50;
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

async function getParticipants(request, env, url) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);

  const rawLimit = Number(url.searchParams.get("limit") || 100);
  const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 100;
  const registeredRow = await env.DB.prepare("SELECT COUNT(*) AS count FROM participants").first();
  const totals = await env.DB.prepare(`
    SELECT
      COUNT(*) AS trade_count,
      COUNT(DISTINCT telegram_user_id) AS active_participants,
      SUM(CASE WHEN side = 'BUY' THEN 1 ELSE 0 END) AS buy_count,
      SUM(CASE WHEN side = 'SELL' THEN 1 ELSE 0 END) AS sell_count,
      COALESCE(SUM(gross_amount), 0) AS gross_turnover,
      MAX(created_at) AS last_trade_at
    FROM trades
  `).first();
  const { results = [] } = await env.DB.prepare(`
    SELECT
      p.display_name,
      COUNT(t.id) AS trade_count,
      SUM(CASE WHEN t.side = 'BUY' THEN 1 ELSE 0 END) AS buy_count,
      SUM(CASE WHEN t.side = 'SELL' THEN 1 ELSE 0 END) AS sell_count,
      COALESCE(SUM(t.gross_amount), 0) AS gross_turnover,
      MIN(t.created_at) AS first_trade_at,
      MAX(t.created_at) AS last_trade_at
    FROM participants AS p
    INNER JOIN trades AS t ON t.telegram_user_id = p.telegram_user_id
    GROUP BY p.telegram_user_id, p.display_name
    ORDER BY trade_count DESC, gross_turnover DESC, last_trade_at DESC
    LIMIT ?
  `).bind(limit).all();

  // Never expose Telegram IDs, usernames, or first names in this public endpoint.
  // Disambiguate duplicate legacy/default labels without revealing private identifiers.
  const nameCounts = new Map();
  const participants = results.map((row) => {
    const rawName = String(row.display_name || "Участник").trim() || "Участник";
    const key = rawName.toLocaleLowerCase("ru-RU");
    const occurrence = (nameCounts.get(key) || 0) + 1;
    nameCounts.set(key, occurrence);
    const displayName = rawName.toLocaleLowerCase("ru-RU") === "участник"
      ? `Без псевдонима №${occurrence}`
      : (occurrence > 1 ? `${rawName} · ${occurrence}` : rawName);
    return {
      display_name: displayName,
      trade_count: Number(row.trade_count || 0),
      buy_count: Number(row.buy_count || 0),
      sell_count: Number(row.sell_count || 0),
      gross_turnover: Number(row.gross_turnover || 0),
      first_trade_at: row.first_trade_at,
      last_trade_at: row.last_trade_at,
    };
  });

  return jsonResponse(request, {
    ok: true,
    registered_participants: Number(registeredRow?.count || 0),
    active_participants: Number(totals?.active_participants || 0),
    total_trade_count: Number(totals?.trade_count || 0),
    buy_count: Number(totals?.buy_count || 0),
    sell_count: Number(totals?.sell_count || 0),
    gross_turnover: Number(totals?.gross_turnover || 0),
    last_trade_at: totals?.last_trade_at || null,
    count: participants.length,
    participants,
    ranking_basis: "Количество сделок, затем оборот",
    note: "Это рейтинг активности, а не индивидуальной доходности. Все участники используют один общий учебный портфель; персональная прибыль и убыток не рассчитываются.",
  });
}

async function getQuotes(request, env, url) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);

  const rawLimit = Number(url.searchParams.get("limit") || 100);
  const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 500) : 100;
  const { results = [] } = await env.DB.prepare(`
    SELECT ticker, company_name, last_price, lot_size, quote_time, trading_date, fetched_at, source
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
      lot_size: Number(row.lot_size || 1),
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
    SELECT ticker, company_name, last_price, lot_size, quote_time, trading_date, fetched_at, source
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
    lot_size: Number(row.lot_size || 1),
    quote_time: row.quote_time,
    trading_date: row.trading_date,
    fetched_at: row.fetched_at,
    age_seconds: ageSeconds,
    stale: ageSeconds == null ? true : ageSeconds > 1800,
    source: row.source,
  });
}

async function getDividends(request, env, url) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);

  const ticker = (url.searchParams.get("ticker") || "").trim().toUpperCase();
  const rawLimit = Number(url.searchParams.get("limit") || 100);
  const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 500) : 100;
  if (ticker && !/^[A-Z0-9._-]{1,20}$/.test(ticker)) {
    return errorResponse(request, "Некорректный тикер для запроса дивидендов.");
  }

  let eventQuery;
  let statusQuery;
  if (ticker) {
    eventQuery = env.DB.prepare(`
      SELECT event_key, ticker, company_name, isin, record_date, payment_date,
             declared_date, value_per_share, currency, yield_percent,
             event_status, event_type, event_stage, period_label,
             source, source_url, source_published_at, fetched_at
      FROM dividend_events
      WHERE ticker = ? AND source <> 'MOEX ISS'
      ORDER BY COALESCE(record_date, payment_date, declared_date, '') DESC, fetched_at DESC
      LIMIT ?
    `).bind(ticker, limit);
    statusQuery = env.DB.prepare(`
      SELECT ticker, sync_status, event_count, fetched_at, error_message, source
      FROM dividend_sync_status WHERE ticker = ? AND source <> 'MOEX ISS'
    `).bind(ticker);
  } else {
    eventQuery = env.DB.prepare(`
      SELECT event_key, ticker, company_name, isin, record_date, payment_date,
             declared_date, value_per_share, currency, yield_percent,
             event_status, event_type, event_stage, period_label,
             source, source_url, source_published_at, fetched_at
      FROM dividend_events
      WHERE source <> 'MOEX ISS'
      ORDER BY COALESCE(record_date, payment_date, declared_date, '') DESC, ticker ASC
      LIMIT ?
    `).bind(limit);
    statusQuery = env.DB.prepare(`
      SELECT ticker, sync_status, event_count, fetched_at, error_message, source
      FROM dividend_sync_status WHERE source <> 'MOEX ISS' ORDER BY ticker ASC
    `);
  }

  const [eventResult, statusResult] = await Promise.all([eventQuery.all(), statusQuery.all()]);
  const syncStatuses = (statusResult.results || []).map((row) => ({
    ticker: row.ticker,
    status: row.sync_status,
    event_count: Number(row.event_count || 0),
    fetched_at: row.fetched_at,
    error_message: row.error_message || null,
    source: row.source,
  }));

  return jsonResponse(request, {
    ok: true,
    ticker: ticker || null,
    count: (eventResult.results || []).length,
    events: (eventResult.results || []).map((row) => ({
      event_key: row.event_key,
      ticker: row.ticker,
      company_name: row.company_name,
      isin: row.isin,
      record_date: row.record_date,
      payment_date: row.payment_date,
      declared_date: row.declared_date,
      value_per_share: row.value_per_share == null ? null : Number(row.value_per_share),
      currency: row.currency || "RUB",
      yield_percent: row.yield_percent == null ? null : Number(row.yield_percent),
      event_status: row.event_status || null,
      event_type: row.event_type || null,
      event_stage: row.event_stage || "unknown",
      period_label: row.period_label || null,
      source: row.source,
      source_url: row.source_url || null,
      source_published_at: row.source_published_at || null,
      fetched_at: row.fetched_at,
    })),
    sync_status: ticker ? (syncStatuses[0] || null) : null,
    sync_statuses: ticker ? undefined : syncStatuses,
    note: "Дивиденды загружаются из официальных историй и сообщений эмитентов. Отсутствие записи в одном источнике не доказывает отсутствие выплаты; дата реестра не равна дате перечисления денег.",
  });
}

async function ingestMoexDividends(request, env) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);
  if (!env.MOEX_INGEST_TOKEN) return errorResponse(request, "Секрет MOEX_INGEST_TOKEN не настроен в Worker.", 503);

  const authHeader = request.headers.get("Authorization") || "";
  const suppliedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!constantTimeEqual(suppliedToken, env.MOEX_INGEST_TOKEN)) {
    return errorResponse(request, "Недействительный токен синхронизации.", 401);
  }

  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > 512 * 1024) return errorResponse(request, "Размер пакета дивидендов превышает 512 КБ.", 413);

  let payload;
  try { payload = await request.json(); } catch {
    return errorResponse(request, "Тело запроса должно быть корректным JSON.", 400);
  }
  if (!payload || !Array.isArray(payload.syncs) || payload.syncs.length < 1 || payload.syncs.length > 100 || !Array.isArray(payload.events) || payload.events.length > 1000) {
    return errorResponse(request, "Ожидаются массивы syncs (1–100) и events (0–1000).", 400);
  }

  const validDate = (value) => value == null || value === "" || /^\d{4}-\d{2}-\d{2}$/.test(String(value));
  const uniqueEvents = new Map();
  for (const item of payload.events) {
    const eventKey = String(item?.event_key || "").trim();
    const ticker = String(item?.ticker || "").trim().toUpperCase();
    const companyName = String(item?.company_name || ticker).trim().slice(0, 120);
    const rawValue = item?.value_per_share;
    const value = rawValue == null || rawValue === "" ? null : Number(rawValue);
    const rawYield = item?.yield_percent;
    const yieldPercent = rawYield == null || rawYield === "" ? null : Number(rawYield);
    const recordDate = item?.record_date == null || item.record_date === "" ? null : String(item.record_date).slice(0, 10);
    const paymentDate = item?.payment_date == null || item.payment_date === "" ? null : String(item.payment_date).slice(0, 10);
    const declaredDate = item?.declared_date == null || item.declared_date === "" ? null : String(item.declared_date).slice(0, 10);
    const currency = String(item?.currency || "RUB").trim().toUpperCase().slice(0, 10) || "RUB";

    if (!/^[A-Z0-9._-]{1,20}$/.test(ticker) || !eventKey || eventKey.length > 200 || !companyName) {
      return errorResponse(request, "Некорректный ticker, event_key или company_name в событии дивиденда.", 400);
    }
    if (![recordDate, paymentDate, declaredDate].every(validDate)) {
      return errorResponse(request, `Некорректная дата дивидендного события для ${ticker}.`, 400);
    }
    if (value !== null && (!Number.isFinite(value) || value < 0 || value > 1_000_000_000)) {
      return errorResponse(request, `Некорректная сумма дивиденда для ${ticker}.`, 400);
    }
    if (yieldPercent !== null && !Number.isFinite(yieldPercent)) {
      return errorResponse(request, `Некорректная дивидендная доходность для ${ticker}.`, 400);
    }

    uniqueEvents.set(eventKey, {
      eventKey, ticker, companyName,
      isin: item?.isin == null ? null : String(item.isin).slice(0, 20),
      recordDate, paymentDate, declaredDate,
      value, currency, yieldPercent,
      eventStatus: item?.event_status == null ? null : String(item.event_status).slice(0, 100),
      eventType: item?.event_type == null ? null : String(item.event_type).slice(0, 100),
    });
  }

  const syncs = new Map();
  for (const item of payload.syncs) {
    const ticker = String(item?.ticker || "").trim().toUpperCase();
    const status = String(item?.status || "").trim().toLowerCase();
    const eventCount = Number(item?.event_count || 0);
    if (!/^[A-Z0-9._-]{1,20}$/.test(ticker) || !["ok", "empty", "error"].includes(status) || !Number.isInteger(eventCount) || eventCount < 0) {
      return errorResponse(request, "Некорректная запись статуса синхронизации дивидендов.", 400);
    }
    syncs.set(ticker, {
      ticker, status, eventCount,
      errorMessage: item?.error_message == null ? null : String(item.error_message).slice(0, 500),
    });
  }

  const eventStatements = [...uniqueEvents.values()].map((event) => env.DB.prepare(`
    INSERT INTO dividend_events (
      event_key, ticker, company_name, isin, record_date, payment_date, declared_date,
      value_per_share, currency, yield_percent, event_status, event_type, source, fetched_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'MOEX ISS', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(event_key) DO UPDATE SET
      ticker = excluded.ticker,
      company_name = excluded.company_name,
      isin = excluded.isin,
      record_date = excluded.record_date,
      payment_date = excluded.payment_date,
      declared_date = excluded.declared_date,
      value_per_share = excluded.value_per_share,
      currency = excluded.currency,
      yield_percent = excluded.yield_percent,
      event_status = excluded.event_status,
      event_type = excluded.event_type,
      source = excluded.source,
      fetched_at = excluded.fetched_at
  `).bind(
    event.eventKey, event.ticker, event.companyName, event.isin, event.recordDate,
    event.paymentDate, event.declaredDate, event.value, event.currency,
    event.yieldPercent, event.eventStatus, event.eventType
  ));

  for (let offset = 0; offset < eventStatements.length; offset += 50) {
    await env.DB.batch(eventStatements.slice(offset, offset + 50));
  }

  const syncStatements = [...syncs.values()].map((status) => env.DB.prepare(`
    INSERT INTO dividend_sync_status (ticker, sync_status, event_count, fetched_at, error_message, source)
    VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?, 'MOEX ISS')
    ON CONFLICT(ticker) DO UPDATE SET
      sync_status = excluded.sync_status,
      event_count = excluded.event_count,
      fetched_at = excluded.fetched_at,
      error_message = excluded.error_message,
      source = excluded.source
  `).bind(status.ticker, status.status, status.eventCount, status.errorMessage));
  if (syncStatements.length) await env.DB.batch(syncStatements);

  return jsonResponse(request, {
    ok: true,
    saved_events: uniqueEvents.size,
    synced_tickers: [...syncs.keys()],
    statuses: [...syncs.values()].map((status) => ({ ticker: status.ticker, status: status.status, event_count: status.eventCount })),
    source: "MOEX ISS",
    received_at: new Date().toISOString(),
  });
}


async function ingestCompanyDividends(request, env) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);
  if (!env.MOEX_INGEST_TOKEN) return errorResponse(request, "Секрет MOEX_INGEST_TOKEN не настроен в Worker.", 503);

  const authHeader = request.headers.get("Authorization") || "";
  const suppliedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!constantTimeEqual(suppliedToken, env.MOEX_INGEST_TOKEN)) {
    return errorResponse(request, "Недействительный токен синхронизации.", 401);
  }

  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > 512 * 1024) return errorResponse(request, "Размер пакета дивидендов превышает 512 КБ.", 413);

  let payload;
  try { payload = await request.json(); } catch {
    return errorResponse(request, "Тело запроса должно быть корректным JSON.", 400);
  }
  if (!payload || !Array.isArray(payload.syncs) || payload.syncs.length < 1 || payload.syncs.length > 10 || !Array.isArray(payload.events) || payload.events.length > 1000) {
    return errorResponse(request, "Ожидаются массивы syncs (1–10) и events (0–1000).", 400);
  }

  const allowedHosts = ["sberbank.com", "sberbank.ru", "lukoil.ru", "yandex.ru", "gazprom.ru", "tatneft.ru", "e-disclosure.ru", "e-disclosure.azipi.ru"];
  const validDate = (value) => value == null || value === "" || /^\d{4}-\d{2}-\d{2}$/.test(String(value));
  const validStages = new Set(["recommended", "approved", "paid", "partially_paid", "not_declared", "rejected", "unknown"]);
  const uniqueEvents = new Map();

  for (const item of payload.events) {
    const eventKey = String(item?.event_key || "").trim();
    const ticker = String(item?.ticker || "").trim().toUpperCase();
    const companyName = String(item?.company_name || ticker).trim().slice(0, 120);
    const rawValue = item?.value_per_share;
    const value = rawValue == null || rawValue === "" ? null : Number(rawValue);
    const recordDate = item?.record_date == null || item.record_date === "" ? null : String(item.record_date).slice(0, 10);
    const paymentDate = item?.payment_date == null || item.payment_date === "" ? null : String(item.payment_date).slice(0, 10);
    const declaredDate = item?.declared_date == null || item.declared_date === "" ? null : String(item.declared_date).slice(0, 10);
    const sourcePublishedAt = item?.source_published_at == null || item.source_published_at === "" ? null : String(item.source_published_at).slice(0, 10);
    const currency = String(item?.currency || "RUB").trim().toUpperCase().slice(0, 10) || "RUB";
    const eventStage = String(item?.event_stage || "unknown").trim().toLowerCase();
    const source = String(item?.source || "Официальный сайт эмитента").trim().slice(0, 120);
    const periodLabel = item?.period_label == null ? null : String(item.period_label).trim().slice(0, 120) || null;
    const sourceUrl = item?.source_url == null ? null : String(item.source_url).trim().slice(0, 1000);

    if (!/^[A-Z0-9._-]{1,20}$/.test(ticker) || !eventKey || eventKey.length > 200 || !companyName) {
      return errorResponse(request, "Некорректный ticker, event_key или company_name в событии дивиденда.", 400);
    }
    if (![recordDate, paymentDate, declaredDate, sourcePublishedAt].every(validDate)) {
      return errorResponse(request, `Некорректная дата дивидендного события для ${ticker}.`, 400);
    }
    if (value !== null && (!Number.isFinite(value) || value < 0 || value > 1_000_000_000)) {
      return errorResponse(request, `Некорректная сумма дивиденда для ${ticker}.`, 400);
    }
    if (!validStages.has(eventStage)) return errorResponse(request, `Недопустимый статус события для ${ticker}.`, 400);
    if (sourceUrl) {
      let parsed;
      try { parsed = new URL(sourceUrl); } catch { return errorResponse(request, "Некорректная ссылка на первоисточник.", 400); }
      const host = parsed.hostname.toLowerCase();
      const allowed = allowedHosts.some((domain) => host === domain || host.endsWith(`.${domain}`));
      if (parsed.protocol !== "https:" || !allowed) {
        return errorResponse(request, "Ссылка на источник должна вести на официальный домен поддерживаемого эмитента.", 400);
      }
    }

    uniqueEvents.set(eventKey, {
      eventKey, ticker, companyName,
      isin: item?.isin == null ? null : String(item.isin).slice(0, 20),
      recordDate, paymentDate, declaredDate, sourcePublishedAt,
      value, currency, eventStage, source, sourceUrl, periodLabel,
      eventStatus: item?.event_status == null ? null : String(item.event_status).slice(0, 160),
      eventType: item?.event_type == null ? null : String(item.event_type).slice(0, 100),
    });
  }

  const syncs = new Map();
  for (const item of payload.syncs) {
    const ticker = String(item?.ticker || "").trim().toUpperCase();
    const status = String(item?.status || "").trim().toLowerCase();
    const eventCount = Number(item?.event_count || 0);
    if (!/^[A-Z0-9._-]{1,20}$/.test(ticker) || !["ok", "empty", "error"].includes(status) || !Number.isInteger(eventCount) || eventCount < 0) {
      return errorResponse(request, "Некорректная запись статуса синхронизации дивидендов.", 400);
    }
    syncs.set(ticker, {
      ticker, status, eventCount,
      errorMessage: item?.error_message == null ? null : String(item.error_message).slice(0, 500),
      source: String(item?.source || "Официальный сайт эмитента").trim().slice(0, 120),
    });
  }

  const eventStatements = [...uniqueEvents.values()].map((event) => env.DB.prepare(`
    INSERT INTO dividend_events (
      event_key, ticker, company_name, isin, record_date, payment_date, declared_date,
      value_per_share, currency, yield_percent, event_status, event_type,
      event_stage, period_label, source, source_url, source_published_at, fetched_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(event_key) DO UPDATE SET
      ticker = excluded.ticker,
      company_name = excluded.company_name,
      isin = excluded.isin,
      record_date = excluded.record_date,
      payment_date = excluded.payment_date,
      declared_date = excluded.declared_date,
      value_per_share = excluded.value_per_share,
      currency = excluded.currency,
      event_status = excluded.event_status,
      event_type = excluded.event_type,
      event_stage = excluded.event_stage,
      period_label = excluded.period_label,
      source = excluded.source,
      source_url = excluded.source_url,
      source_published_at = excluded.source_published_at,
      fetched_at = excluded.fetched_at
  `).bind(
    event.eventKey, event.ticker, event.companyName, event.isin, event.recordDate,
    event.paymentDate, event.declaredDate, event.value, event.currency,
    event.eventStatus, event.eventType, event.eventStage, event.periodLabel,
    event.source, event.sourceUrl, event.sourcePublishedAt
  ));

  for (let offset = 0; offset < eventStatements.length; offset += 50) {
    await env.DB.batch(eventStatements.slice(offset, offset + 50));
  }

  const syncStatements = [...syncs.values()].map((status) => env.DB.prepare(`
    INSERT INTO dividend_sync_status (ticker, sync_status, event_count, fetched_at, error_message, source)
    VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?, ?)
    ON CONFLICT(ticker) DO UPDATE SET
      sync_status = excluded.sync_status,
      event_count = excluded.event_count,
      fetched_at = excluded.fetched_at,
      error_message = excluded.error_message,
      source = excluded.source
  `).bind(status.ticker, status.status, status.eventCount, status.errorMessage, status.source));
  if (syncStatements.length) await env.DB.batch(syncStatements);

  return jsonResponse(request, {
    ok: true,
    saved_events: uniqueEvents.size,
    synced_tickers: [...syncs.keys()],
    statuses: [...syncs.values()].map((status) => ({ ticker: status.ticker, status: status.status, event_count: status.eventCount, source: status.source })),
    source: "Official issuer sites",
    received_at: new Date().toISOString(),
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
    const rawLotSize = item?.lot_size == null ? 1 : Number(item.lot_size);
    const lotSize = Number.isInteger(rawLotSize) && rawLotSize > 0 ? rawLotSize : 0;
    const quoteTime = item?.quote_time == null ? null : String(item.quote_time).slice(0, 40);
    const tradingDate = item?.trading_date == null ? null : String(item.trading_date).slice(0, 20);

    if (!/^[A-Z0-9._-]{1,20}$/.test(ticker)) {
      return errorResponse(request, `Некорректный тикер в пакете: ${ticker || "пустое значение"}.`, 400);
    }
    if (!companyName || !Number.isFinite(lastPrice) || lastPrice <= 0 || lastPrice > 1_000_000_000 || !lotSize) {
      return errorResponse(request, `Некорректная цена, размер лота или название для ${ticker}.`, 400);
    }
    if (tradingDate && !/^\d{4}-\d{2}-\d{2}$/.test(tradingDate)) {
      return errorResponse(request, `Некорректная дата торгов для ${ticker}.`, 400);
    }

    unique.set(ticker, { ticker, companyName, lastPrice, lotSize, quoteTime, tradingDate });
  }

  const statements = [...unique.values()].map((quote) => env.DB.prepare(`
    INSERT INTO market_quotes
      (ticker, company_name, last_price, lot_size, quote_time, trading_date, fetched_at, source)
    VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'MOEX ISS')
    ON CONFLICT(ticker) DO UPDATE SET
      company_name = excluded.company_name,
      last_price = excluded.last_price,
      lot_size = excluded.lot_size,
      quote_time = excluded.quote_time,
      trading_date = excluded.trading_date,
      fetched_at = excluded.fetched_at,
      source = excluded.source
  `).bind(quote.ticker, quote.companyName, quote.lastPrice, quote.lotSize, quote.quoteTime, quote.tradingDate));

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


// ---------- Telegram public paper-trading bot ----------

function formatRub(value) {
  return new Intl.NumberFormat("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value || 0)) + " ₽";
}

function formatTradingDate(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return "не указана";
  const [year, month, day] = String(value).split("-");
  return `${day}.${month}.${year}`;
}

async function telegramCall(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  let body;
  try { body = await response.json(); } catch { throw new Error(`Telegram ${method} returned non-JSON HTTP ${response.status}`); }
  if (!response.ok || !body?.ok) {
    throw new Error(`Telegram ${method} failed: HTTP ${response.status}; ${String(body?.description || "unknown error").slice(0, 300)}`);
  }
  return body.result;
}

async function sendTelegramMessage(env, chatId, text, replyMarkup = null) {
  const payload = { chat_id: chatId, text, disable_web_page_preview: true };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return telegramCall(env, "sendMessage", payload);
}

async function answerTelegramCallback(env, callbackId, text = "") {
  return telegramCall(env, "answerCallbackQuery", { callback_query_id: callbackId, text: String(text).slice(0, 180) });
}

async function ensureParticipant(env, user) {
  const userId = String(user?.id || "");
  if (!/^\d{1,24}$/.test(userId)) throw new Error("Invalid Telegram user id");
  const username = user?.username ? String(user.username).slice(0, 64) : null;
  const firstName = user?.first_name ? String(user.first_name).slice(0, 64) : null;
  await env.DB.prepare(`
    INSERT INTO participants (telegram_user_id, username, first_name, display_name)
    VALUES (?, ?, ?, 'Участник')
    ON CONFLICT(telegram_user_id) DO UPDATE SET
      username = excluded.username,
      first_name = excluded.first_name,
      last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  `).bind(userId, username, firstName).run();
  const participant = await env.DB.prepare("SELECT display_name FROM participants WHERE telegram_user_id = ?").bind(userId).first();
  return { userId, displayName: String(participant?.display_name || "Участник") };
}

async function findQuoteByUserText(env, text) {
  const query = String(text || "").trim().toLowerCase();
  if (!query || query.length > 80) return null;
  const aliases = {
    "сбербанк": "SBER", "сбер": "SBER", "sber": "SBER",
    "газпром": "GAZP", "gazprom": "GAZP", "gazp": "GAZP",
    "лукойл": "LKOH", "лукоил": "LKOH", "lukoil": "LKOH", "lkoh": "LKOH",
    "яндекс": "YDEX", "yandex": "YDEX", "ydex": "YDEX",
    "татнефть": "TATN", "tatneft": "TATN", "tatn": "TATN",
  };
  const target = aliases[query] || query.toUpperCase();
  const { results = [] } = await env.DB.prepare(`
    SELECT ticker, company_name, last_price, lot_size, quote_time, trading_date, fetched_at, source
    FROM market_quotes WHERE last_price IS NOT NULL AND last_price > 0
    ORDER BY ticker ASC LIMIT 100
  `).all();
  const direct = results.find((row) => String(row.ticker).toUpperCase() === target);
  if (direct) return direct;
  return results.find((row) => String(row.company_name || "").toLowerCase().includes(query)) || null;
}

async function getCommonPortfolio(env) {
  const state = await env.DB.prepare("SELECT portfolio_name, initial_cash, cash_balance FROM portfolio_state WHERE id = 1").first();
  if (!state) throw new Error("Portfolio state row is missing");
  const { results = [] } = await env.DB.prepare(`
    SELECT p.ticker, p.company_name, p.quantity_shares, p.average_cost, q.last_price
    FROM positions p LEFT JOIN market_quotes q ON q.ticker = p.ticker ORDER BY p.ticker
  `).all();
  const positions = results.map((row) => ({
    ticker: row.ticker,
    company_name: row.company_name,
    quantity: Number(row.quantity_shares),
    average_cost: Number(row.average_cost),
    last_price: row.last_price == null ? null : Number(row.last_price),
  }));
  const marketValue = positions.reduce((sum, item) => sum + (item.last_price == null ? 0 : item.last_price * item.quantity), 0);
  const total = Number(state.cash_balance) + marketValue;
  const initial = Number(state.initial_cash);
  return { cash: Number(state.cash_balance), marketValue, total, initial, returnPct: initial > 0 ? (total / initial - 1) * 100 : 0, positions };
}

async function sendPortfolioSummary(env, chatId) {
  const portfolio = await getCommonPortfolio(env);
  const lines = [
    "ОБЩИЙ УЧЕБНЫЙ ПОРТФЕЛЬ",
    `Денежный остаток: ${formatRub(portfolio.cash)}`,
    `Рыночная стоимость акций: ${formatRub(portfolio.marketValue)}`,
    `Оценочная стоимость: ${formatRub(portfolio.total)}`,
    `Доходность к начальному капиталу: ${portfolio.returnPct >= 0 ? "+" : ""}${portfolio.returnPct.toFixed(2)}%`,
    "",
    "Позиции:",
    ...(portfolio.positions.length ? portfolio.positions.map((p) => `${p.ticker}: ${p.quantity} акций · ${p.last_price == null ? "нет цены" : formatRub(p.last_price)}`) : ["Пока нет открытых позиций."]),
    "",
    "Это один общий учебный портфель: сделки всех участников меняют один денежный остаток и одни позиции.",
  ];
  await sendTelegramMessage(env, chatId, lines.join("\n"));
}

async function sendRecentTrades(env, chatId) {
  const { results = [] } = await env.DB.prepare(`
    SELECT display_name, side, ticker, quantity_shares, price_per_share, gross_amount, created_at
    FROM trades ORDER BY id DESC LIMIT 10
  `).all();
  if (!results.length) return sendTelegramMessage(env, chatId, "Журнал пока пуст. Первую виртуальную сделку можно совершить после выбора акции.");
  const lines = ["ПОСЛЕДНИЕ 10 СДЕЛОК", ...results.map((row) => {
    const side = row.side === "BUY" ? "Покупка" : "Продажа";
    return `${row.display_name}: ${side} ${row.ticker} · ${row.quantity_shares} акций · ${formatRub(row.price_per_share)} · ${formatRub(row.gross_amount)}`;
  })];
  await sendTelegramMessage(env, chatId, lines.join("\n"));
}

async function sendParticipantSummary(env, chatId) {
  const { results = [] } = await env.DB.prepare(`
    SELECT p.display_name,
           COUNT(t.id) AS trade_count,
           SUM(CASE WHEN t.side = 'BUY' THEN 1 ELSE 0 END) AS buy_count,
           SUM(CASE WHEN t.side = 'SELL' THEN 1 ELSE 0 END) AS sell_count,
           COALESCE(SUM(t.gross_amount), 0) AS gross_turnover
    FROM participants p
    INNER JOIN trades t ON t.telegram_user_id = p.telegram_user_id
    GROUP BY p.telegram_user_id, p.display_name
    ORDER BY trade_count DESC, gross_turnover DESC
    LIMIT 10
  `).all();
  if (!results.length) {
    return sendTelegramMessage(env, chatId, "Пока нет участников с совершёнными сделками. Чтобы указать публичное имя, используйте /name ВашПсевдоним.");
  }
  const lines = [
    "АКТИВНОСТЬ УЧАСТНИКОВ",
    "Рейтинг по количеству сделок и обороту, не по доходности.",
    "Портфель общий, персональная прибыль не рассчитывается.",
    "",
    ...results.map((row, index) => `${index + 1}. ${row.display_name || "Участник"} — ${Number(row.trade_count || 0)} сделок · покупок ${Number(row.buy_count || 0)} · продаж ${Number(row.sell_count || 0)} · оборот ${formatRub(row.gross_turnover)}`),
    "",
    "Задать или изменить своё имя: /name ВашПсевдоним",
  ];
  await sendTelegramMessage(env, chatId, lines.join("\n"));
}

async function showTelegramQuote(env, chatId, quote) {
  const lotSize = Math.max(1, Number(quote.lot_size || 1));
  const price = Number(quote.last_price);
  const fetchedMs = Date.parse(quote.fetched_at);
  const ageHours = Number.isFinite(fetchedMs) ? Math.max(0, (Date.now() - fetchedMs) / 3600000) : null;
  const freshness = ageHours == null ? "Срок свежести снимка неизвестен." : ageHours > 72 ? "ВНИМАНИЕ: снимок старше 72 часов; операции временно недоступны." : `Снимок получен ${ageHours.toFixed(1)} ч назад.`;
  const lines = [
    `${quote.company_name || quote.ticker} (${quote.ticker})`,
    `Последняя доступная цена: ${formatRub(price)} за акцию`,
    `Размер лота MOEX: ${lotSize} акций`,
    `Стоимость одного лота: ${formatRub(price * lotSize)}`,
    `Дата торгов: ${formatTradingDate(quote.trading_date)}`,
    `Время котировки: ${quote.quote_time || "не указано"}`,
    `Источник: ${quote.source || "MOEX ISS"}`,
    freshness,
    "",
    "Учебная симуляция. Реальные заявки брокеру не отправляются.",
  ];
  const canTrade = ageHours !== null && ageHours <= 72;
  const keyboard = canTrade ? { inline_keyboard: [[
    { text: "Купить", callback_data: `BUY|${quote.ticker}` },
    { text: "Продать", callback_data: `SELL|${quote.ticker}` },
  ], [{ text: "Общий портфель", callback_data: "PORTFOLIO" }]] } : { inline_keyboard: [[{ text: "Общий портфель", callback_data: "PORTFOLIO" }]] };
  await sendTelegramMessage(env, chatId, lines.join("\n"), keyboard);
}

async function startTelegramSession(env, userId, action, ticker, quote) {
  const lotSize = Math.max(1, Number(quote.lot_size || 1));
  const now = new Date();
  const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  await env.DB.prepare(`
    INSERT INTO telegram_sessions
      (telegram_user_id, action, ticker, company_name, state, lot_size, quote_time, trading_date, quote_fetched_at, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'AWAIT_QUANTITY', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(telegram_user_id) DO UPDATE SET
      action = excluded.action,
      ticker = excluded.ticker,
      company_name = excluded.company_name,
      state = excluded.state,
      lot_size = excluded.lot_size,
      quantity_lots = NULL,
      quantity_shares = NULL,
      price_per_share = NULL,
      gross_amount = NULL,
      quote_time = excluded.quote_time,
      trading_date = excluded.trading_date,
      quote_fetched_at = excluded.quote_fetched_at,
      created_at = excluded.created_at,
      expires_at = excluded.expires_at
  `).bind(userId, action, ticker, quote.company_name, lotSize, quote.quote_time, quote.trading_date, quote.fetched_at, now.toISOString(), expires).run();
}

async function getTelegramSession(env, userId) {
  return env.DB.prepare("SELECT * FROM telegram_sessions WHERE telegram_user_id = ?").bind(userId).first();
}

async function handleTelegramMessage(env, message, updateId) {
  const user = message.from;
  if (!user || !message.chat?.id) return;

  const participant = await ensureParticipant(env, user);
  const chatId = message.chat.id;
  const text = String(message.text || "").trim();
  const namePromptText = "Введите публичный псевдоним одним сообщением (1–32 символа).";
  const forceNameReply = {
    force_reply: true,
    selective: true,
    input_field_placeholder: "Ваш псевдоним (до 32 символов)",
  };

  const promptForName = async (extraText = "") => {
    const prompt = extraText ? `${namePromptText}\n${extraText}` : namePromptText;
    await sendTelegramMessage(env, chatId, prompt, forceNameReply);
  };

  const savePublicName = async (rawName) => {
    const newName = String(rawName || "").trim().replace(/\s+/g, " ");
    if (!newName || Array.from(newName).length > 32 || /[\r\n<>]/.test(newName) || newName.toLocaleLowerCase("ru-RU") === "участник") {
      await promptForName("Имя должно содержать от 1 до 32 символов; слово «Участник» использовать нельзя.");
      return;
    }

    const existingNames = await env.DB.prepare("SELECT telegram_user_id, display_name FROM participants").all();
    const normalizedName = newName.toLocaleLowerCase("ru-RU");
    const nameTaken = (existingNames.results || []).some((row) =>
      String(row.telegram_user_id) !== participant.userId &&
      String(row.display_name || "").trim().toLocaleLowerCase("ru-RU") === normalizedName
    );
    if (nameTaken) {
      await promptForName("Это имя уже занято. Пожалуйста, выберите другое.");
      return;
    }

    await env.DB.batch([
      env.DB.prepare("UPDATE participants SET display_name = ?, last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE telegram_user_id = ?").bind(newName, participant.userId),
      env.DB.prepare("UPDATE trades SET display_name = ? WHERE telegram_user_id = ?").bind(newName, participant.userId),
    ]);
    await sendTelegramMessage(env, chatId, `Ваш публичный псевдоним установлен: ${newName}. Он также применён к вашим предыдущим сделкам в журнале.`);
  };

  if (!text) {
    await sendTelegramMessage(env, chatId, "Пока я обрабатываю текстовые сообщения. Нажмите кнопку с тикером или отправьте тикер/название акции, например SBER или Сбербанк.");
    return;
  }

  const commandToken = text.split(/\s+/)[0];
  const command = commandToken.split("@")[0].toLowerCase();

  // Accept a name entered as a reply to the bot's ForceReply prompt.
  const replyText = String(message.reply_to_message?.text || "");
  const isNamePromptReply = message.reply_to_message?.from?.is_bot === true && replyText.startsWith(namePromptText);
  if (isNamePromptReply && !text.startsWith("/")) {
    await savePublicName(text);
    return;
  }

  if (command === "/start" || command === "/help") {
    const replyKeyboard = {
      keyboard: [
        [{ text: "SBER" }, { text: "GAZP" }],
        [{ text: "LKOH" }, { text: "YDEX" }, { text: "TATN" }],
        [{ text: "/start" }, { text: "/name" }],
        [{ text: "Общий портфель" }, { text: "Последние сделки" }],
        [{ text: "Активность участников" }, { text: "/cancel" }],
      ],
      resize_keyboard: true,
      is_persistent: true,
      input_field_placeholder: "Выберите тикер или действие",
    };

    await sendTelegramMessage(env, chatId, [
      "Добро пожаловать в MOEX Paper Portfolio!",
      "",
      "Это публичный учебный портфель с общими виртуальными деньгами. Все участники покупают и продают в одном общем портфеле; это не личные счета и не реальные биржевые сделки.",
      "",
      "Сначала выберите тикер кнопкой: SBER, GAZP, LKOH, YDEX или TATN.",
      "После выбора акции появятся кнопки Купить и Продать. Затем укажите количество лотов и подтвердите операцию.",
      "",
      "/start — снова показать главное меню",
      "/name — задать публичный псевдоним (бот попросит ввести его отдельным сообщением)",
      "/portfolio — общий портфель",
      "/trades — последние сделки",
      "/participants — активность участников",
      "/cancel — отменить текущую операцию",
      "",
      "По умолчанию в журнале отображается «Участник». После задания псевдонима он будет применён и к вашим предыдущим сделкам. Telegram ID не публикуется.",
    ].join("\n"), replyKeyboard);
    return;
  }

  if (command === "/name") {
    const newName = text.slice(commandToken.length).trim();
    if (!newName) {
      await promptForName();
      return;
    }
    await savePublicName(newName);
    return;
  }

  if (command === "/cancel") {
    await env.DB.prepare("DELETE FROM telegram_sessions WHERE telegram_user_id = ?").bind(participant.userId).run();
    await sendTelegramMessage(env, chatId, "Текущая операция отменена.");
    return;
  }
  if (command === "/portfolio" || text === "Общий портфель") {
    await sendPortfolioSummary(env, chatId);
    return;
  }
  if (command === "/trades" || text === "Последние сделки") {
    await sendRecentTrades(env, chatId);
    return;
  }
  if (command === "/participants" || text === "Активность участников") {
    await sendParticipantSummary(env, chatId);
    return;
  }

  // Resolve a selected ticker before interpreting text as a trade quantity.
  // This lets the user switch to another ticker even while a trade is in progress.
  const session = await getTelegramSession(env, participant.userId);
  const quote = await findQuoteByUserText(env, text);
  if (quote) {
    if (session) {
      await env.DB.prepare("DELETE FROM telegram_sessions WHERE telegram_user_id = ?").bind(participant.userId).run();
      await sendTelegramMessage(env, chatId, "Предыдущая незавершённая операция отменена: выбран другой тикер.");
    }
    await showTelegramQuote(env, chatId, quote);
    return;
  }

  if (session?.state === "AWAIT_QUANTITY") {
    await handleTelegramQuantity(env, chatId, participant, session, text);
    return;
  }

  await sendTelegramMessage(env, chatId, "Не нашёл эту акцию в загруженных котировках. Пока доступны: SBER, GAZP, LKOH, YDEX, TATN. Нажмите кнопку с тикером или напишите тикер/название компании.");
}

async function handleTelegramQuantity(env, chatId, participant, session, text) {
  const lots = Number(text.replace(/\s/g, ""));
  if (!Number.isSafeInteger(lots) || lots <= 0 || lots > 10000) {
    await sendTelegramMessage(env, chatId, "Введите целое положительное количество лотов от 1 до 10 000. Для отмены отправьте /cancel.");
    return;
  }
  const quote = await env.DB.prepare(`
    SELECT ticker, company_name, last_price, lot_size, quote_time, trading_date, fetched_at
    FROM market_quotes WHERE ticker = ?
  `).bind(session.ticker).first();
  if (!quote || !(Number(quote.last_price) > 0)) {
    await sendTelegramMessage(env, chatId, "Котировка больше недоступна. Найдите акцию заново.");
    await env.DB.prepare("DELETE FROM telegram_sessions WHERE telegram_user_id = ?").bind(participant.userId).run();
    return;
  }
  const fetchedMs = Date.parse(quote.fetched_at);
  if (!Number.isFinite(fetchedMs) || Date.now() - fetchedMs > 72 * 3600000) {
    await sendTelegramMessage(env, chatId, "Снимок котировки старше 72 часов. Сделка не может быть подтверждена до обновления данных MOEX.");
    await env.DB.prepare("DELETE FROM telegram_sessions WHERE telegram_user_id = ?").bind(participant.userId).run();
    return;
  }
  const lotSize = Math.max(1, Number(quote.lot_size || session.lot_size || 1));
  const shares = lots * lotSize;
  const price = Number(quote.last_price);
  const gross = Math.round(price * shares * 100) / 100;
  if (!Number.isSafeInteger(shares) || shares > 1_000_000 || !Number.isFinite(gross) || gross <= 0) {
    await sendTelegramMessage(env, chatId, "Слишком большой объём операции. Уменьшите количество лотов.");
    return;
  }

  if (session.action === "BUY") {
    const state = await env.DB.prepare("SELECT cash_balance FROM portfolio_state WHERE id = 1").first();
    if (!state || Number(state.cash_balance) < gross) {
      await sendTelegramMessage(env, chatId, `Недостаточно виртуальных средств. Стоимость операции ${formatRub(gross)}, доступно ${formatRub(state?.cash_balance || 0)}.`);
      return;
    }
  } else {
    const position = await env.DB.prepare("SELECT quantity_shares FROM positions WHERE ticker = ?").bind(session.ticker).first();
    const available = Number(position?.quantity_shares || 0);
    if (available < shares) {
      await sendTelegramMessage(env, chatId, `В общем портфеле недостаточно ${session.ticker}. Доступно ${available} акций, запрошено ${shares}.`);
      return;
    }
  }

  const expires = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await env.DB.prepare(`
    UPDATE telegram_sessions SET state = 'AWAIT_CONFIRM', quantity_lots = ?, quantity_shares = ?,
      lot_size = ?, price_per_share = ?, gross_amount = ?, quote_time = ?, trading_date = ?,
      quote_fetched_at = ?, expires_at = ?
    WHERE telegram_user_id = ?
  `).bind(lots, shares, lotSize, price, gross, quote.quote_time, quote.trading_date, quote.fetched_at, expires, participant.userId).run();

  const action = session.action === "BUY" ? "ПОКУПКА" : "ПРОДАЖА";
  const markup = { inline_keyboard: [[
    { text: "Подтвердить", callback_data: "CONFIRM" },
    { text: "Отмена", callback_data: "CANCEL" },
  ]] };
  await sendTelegramMessage(env, chatId, [
    `${action}: ${quote.company_name} (${quote.ticker})`,
    `Количество: ${lots} лот(а) × ${lotSize} = ${shares} акций`,
    `Цена за акцию: ${formatRub(price)}`,
    `Стоимость операции: ${formatRub(gross)}`,
    `Последняя дата торгов: ${formatTradingDate(quote.trading_date)}`,
    `Время котировки: ${quote.quote_time || "не указано"}`,
    "",
    "Это виртуальная операция в общем учебном портфеле. Подтвердите её в течение 5 минут.",
  ].join("\n"), markup);
}

async function startTradeFromCallback(env, callback, participant, action, ticker) {
  const quote = await env.DB.prepare(`
    SELECT ticker, company_name, last_price, lot_size, quote_time, trading_date, fetched_at, source
    FROM market_quotes WHERE ticker = ?
  `).bind(ticker).first();
  if (!quote || !(Number(quote.last_price) > 0)) {
    await sendTelegramMessage(env, callback.message.chat.id, `Котировка ${ticker} не найдена в общей базе.`);
    return;
  }
  const fetchedMs = Date.parse(quote.fetched_at);
  if (!Number.isFinite(fetchedMs) || Date.now() - fetchedMs > 72 * 3600000) {
    await sendTelegramMessage(env, callback.message.chat.id, "Снимок котировки старше 72 часов. Сделка временно недоступна до обновления MOEX.");
    return;
  }
  await startTelegramSession(env, participant.userId, action, ticker, quote);
  const lotSize = Math.max(1, Number(quote.lot_size || 1));
  await sendTelegramMessage(env, callback.message.chat.id, [
    `${action === "BUY" ? "Покупка" : "Продажа"}: ${quote.company_name} (${ticker})`,
    `Цена: ${formatRub(quote.last_price)} за акцию`,
    `Размер лота: ${lotSize} акций`,
    `Цена одного лота: ${formatRub(Number(quote.last_price) * lotSize)}`,
    `Дата торгов: ${formatTradingDate(quote.trading_date)}`,
    "",
    "Введите количество лотов целым числом. Для отмены отправьте /cancel.",
  ].join("\n"));
}

async function executeTelegramTrade(env, callback, participant, updateId) {
  const chatId = callback.message.chat.id;
  const session = await getTelegramSession(env, participant.userId);
  if (!session || session.state !== "AWAIT_CONFIRM") {
    await sendTelegramMessage(env, chatId, "Нет ожидающей подтверждения операции. Найдите акцию заново.");
    return;
  }
  if (Date.parse(session.expires_at) < Date.now()) {
    await env.DB.prepare("DELETE FROM telegram_sessions WHERE telegram_user_id = ?").bind(participant.userId).run();
    await sendTelegramMessage(env, chatId, "Время подтверждения истекло. Найдите акцию и начните операцию заново.");
    return;
  }
  const duplicate = await env.DB.prepare("SELECT id FROM trades WHERE telegram_update_id = ?").bind(updateId).first();
  if (duplicate) {
    await sendTelegramMessage(env, chatId, `Операция уже записана. Номер сделки: ${duplicate.id}.`);
    return;
  }
  const ageMs = Date.now() - Date.parse(session.quote_fetched_at || "");
  if (!Number.isFinite(ageMs) || ageMs > 72 * 3600000) {
    await sendTelegramMessage(env, chatId, "Котировка устарела. Сделка не выполнена; запросите обновлённую цену.");
    await env.DB.prepare("DELETE FROM telegram_sessions WHERE telegram_user_id = ?").bind(participant.userId).run();
    return;
  }
  const dailyCount = await env.DB.prepare(`
    SELECT COUNT(*) AS count FROM trades
    WHERE telegram_user_id = ? AND date(created_at) = date('now')
  `).bind(participant.userId).first();
  if (Number(dailyCount?.count || 0) >= 50) {
    await sendTelegramMessage(env, chatId, "Достигнут учебный лимит: не более 50 сделок на участника в сутки.");
    return;
  }

  const ticker = String(session.ticker);
  const shares = Number(session.quantity_shares);
  const lots = Number(session.quantity_lots);
  const lotSize = Number(session.lot_size);
  const price = Number(session.price_per_share);
  const gross = Number(session.gross_amount);
  const quoteTime = session.quote_time || null;
  const companyName = String(session.company_name || ticker);
  if (!Number.isSafeInteger(updateId) || !Number.isSafeInteger(shares) || shares <= 0 || !Number.isSafeInteger(lots) || lots <= 0 || !Number.isSafeInteger(lotSize) || lotSize <= 0 || !(price > 0) || !(gross > 0)) {
    throw new Error("Invalid pending trade data");
  }

  const insertTradeBase = `
    INSERT INTO trades (
      telegram_update_id, telegram_user_id, display_name, side, ticker, company_name,
      quantity_shares, lot_size, price_per_share, gross_amount, commission, quote_time, quote_source
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'MOEX ISS'
    WHERE NOT EXISTS (SELECT 1 FROM trades WHERE telegram_update_id = ?)
  `;

  let statements;
  if (session.action === "BUY") {
    statements = [
      env.DB.prepare(insertTradeBase + " AND EXISTS (SELECT 1 FROM portfolio_state WHERE id = 1 AND cash_balance >= ?)")
        .bind(updateId, participant.userId, participant.displayName, "BUY", ticker, companyName, shares, lotSize, price, gross, quoteTime, updateId, gross),
      env.DB.prepare(`
        UPDATE portfolio_state SET cash_balance = ROUND(cash_balance - ?, 2), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = 1 AND changes() = 1
      `).bind(gross),
      env.DB.prepare(`
        INSERT INTO positions (ticker, company_name, quantity_shares, average_cost, updated_at)
        SELECT ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE changes() = 1
        ON CONFLICT(ticker) DO UPDATE SET
          average_cost = ((positions.quantity_shares * positions.average_cost) + (excluded.quantity_shares * excluded.average_cost))
                         / (positions.quantity_shares + excluded.quantity_shares),
          quantity_shares = positions.quantity_shares + excluded.quantity_shares,
          company_name = excluded.company_name,
          updated_at = excluded.updated_at
      `).bind(ticker, companyName, shares, price),
    ];
  } else {
    const position = await env.DB.prepare("SELECT quantity_shares FROM positions WHERE ticker = ?").bind(ticker).first();
    const available = Number(position?.quantity_shares || 0);
    if (available < shares) {
      await sendTelegramMessage(env, chatId, `Продажа не выполнена: в общем портфеле осталось ${available} акций ${ticker}, запрошено ${shares}.`);
      return;
    }
    const fullClose = available === shares;
    const existenceCondition = fullClose
      ? " AND EXISTS (SELECT 1 FROM positions WHERE ticker = ? AND quantity_shares = ?)"
      : " AND EXISTS (SELECT 1 FROM positions WHERE ticker = ? AND quantity_shares > ?)";
    const insertBinds = [updateId, participant.userId, participant.displayName, "SELL", ticker, companyName, shares, lotSize, price, gross, quoteTime, updateId, ticker, shares];
    const positionChange = fullClose
      ? env.DB.prepare("DELETE FROM positions WHERE ticker = ? AND quantity_shares = ? AND changes() = 1").bind(ticker, shares)
      : env.DB.prepare("UPDATE positions SET quantity_shares = quantity_shares - ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE ticker = ? AND quantity_shares > ? AND changes() = 1").bind(shares, ticker, shares);
    statements = [
      env.DB.prepare(insertTradeBase + existenceCondition).bind(...insertBinds),
      positionChange,
      env.DB.prepare(`
        UPDATE portfolio_state SET cash_balance = ROUND(cash_balance + ?, 2), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = 1 AND changes() = 1
      `).bind(gross),
    ];
  }

  await env.DB.batch(statements);
  const recorded = await env.DB.prepare("SELECT id FROM trades WHERE telegram_update_id = ?").bind(updateId).first();
  if (!recorded) {
    const state = await env.DB.prepare("SELECT cash_balance FROM portfolio_state WHERE id = 1").first();
    const position = await env.DB.prepare("SELECT quantity_shares FROM positions WHERE ticker = ?").bind(ticker).first();
    const reason = session.action === "BUY"
      ? `Недостаточно средств. Доступно ${formatRub(state?.cash_balance || 0)}, требуется ${formatRub(gross)}.`
      : `Недостаточно акций для продажи. Доступно ${Number(position?.quantity_shares || 0)}, требуется ${shares}.`;
    await sendTelegramMessage(env, chatId, `Операция не выполнена. ${reason}`);
    return;
  }

  await env.DB.prepare("DELETE FROM telegram_sessions WHERE telegram_user_id = ?").bind(participant.userId).run();
  const state = await env.DB.prepare("SELECT cash_balance FROM portfolio_state WHERE id = 1").first();
  await sendTelegramMessage(env, chatId, [
    `✅ ${session.action === "BUY" ? "Покупка" : "Продажа"} записана в общий учебный портфель.`,
    `Сделка №${recorded.id}`,
    `${ticker}: ${shares} акций (${lots} лотов) × ${formatRub(price)}`,
    `Сумма: ${formatRub(gross)}`,
    `Новый денежный остаток: ${formatRub(state?.cash_balance || 0)}`,
    "Дашборд обновится при следующей загрузке страницы.",
  ].join("\n"));
}

async function handleTelegramCallback(env, callback, updateId) {
  if (!callback?.from || !callback?.message?.chat?.id) return;
  const participant = await ensureParticipant(env, callback.from);
  const data = String(callback.data || "");
  await answerTelegramCallback(env, callback.id, "Принято");
  if (data === "PORTFOLIO") return sendPortfolioSummary(env, callback.message.chat.id);
  if (data === "CANCEL") {
    await env.DB.prepare("DELETE FROM telegram_sessions WHERE telegram_user_id = ?").bind(participant.userId).run();
    return sendTelegramMessage(env, callback.message.chat.id, "Операция отменена.");
  }
  if (data === "CONFIRM") return executeTelegramTrade(env, callback, participant, updateId);
  const match = /^(BUY|SELL)\|([A-Z0-9._-]{1,20})$/.exec(data);
  if (match) return startTradeFromCallback(env, callback, participant, match[1], match[2]);
  await sendTelegramMessage(env, callback.message.chat.id, "Неизвестная команда кнопки. Найдите акцию заново.");
}

async function telegramWebhook(request, env) {
  if (!env.DB) return errorResponse(request, "D1 binding DB не подключён к Worker.", 503);
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    return errorResponse(request, "Telegram secrets are not configured in Worker.", 503);
  }
  const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  if (!constantTimeEqual(supplied, env.TELEGRAM_WEBHOOK_SECRET)) {
    return errorResponse(request, "Недействительный Telegram webhook secret.", 401);
  }
  let update;
  try { update = await request.json(); } catch { return errorResponse(request, "Некорректный JSON от Telegram.", 400); }
  const updateId = Number(update?.update_id);
  try {
    if (update?.message) await handleTelegramMessage(env, update.message, updateId);
    else if (update?.callback_query) await handleTelegramCallback(env, update.callback_query, updateId);
    return jsonResponse(request, { ok: true, received: true });
  } catch (error) {
    console.error("Telegram webhook processing failed:", error);
    return errorResponse(request, "Не удалось обработать обновление Telegram. Проверьте логи Worker.", 500);
  }
}


export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    try {
      if (url.pathname === "/api/telegram/webhook") {
        if (method !== "POST") return errorResponse(request, "Для Telegram webhook требуется POST.", 405);
        return await telegramWebhook(request, env);
      }

      if (url.pathname === "/api/internal/moex-snapshot") {
        if (method !== "POST") return errorResponse(request, "Для этого маршрута требуется POST.", 405);
        return await ingestMoexSnapshot(request, env);
      }

      if (url.pathname === "/api/internal/moex-dividends") {
        if (method !== "POST") return errorResponse(request, "Для этого маршрута требуется POST.", 405);
        return await ingestMoexDividends(request, env);
      }

      if (url.pathname === "/api/internal/company-dividends") {
        if (method !== "POST") return errorResponse(request, "Для этого маршрута требуется POST.", 405);
        return await ingestCompanyDividends(request, env);
      }

      if (method !== "GET") {
        return errorResponse(request, "Метод не поддерживается.", 405);
      }

      if (url.pathname === "/" || url.pathname === "/api") {
        return jsonResponse(request, {
          ok: true,
          service: "MOEX Paper Portfolio API",
          version: "0.7.0",
          endpoints: [
            "/api/news",
            "/api/health",
            "/api/portfolio",
            "/api/trades",
            "/api/participants",
            "/api/quotes",
            "/api/quote?ticker=SBER",
            "/api/dividends?ticker=SBER",
            "POST /api/internal/moex-snapshot (protected)",
            "POST /api/internal/moex-dividends (legacy protected)",
            "POST /api/internal/company-dividends (official issuer sources; protected)",
            "POST /api/telegram/webhook (Telegram secret protected)",
          ],
        });
      }
      if (url.pathname === "/api/news") return await getMarketNews(request);
      if (url.pathname === "/api/health") return await getHealth(request, env);
      if (url.pathname === "/api/portfolio") return await getPortfolio(request, env);
      if (url.pathname === "/api/trades") return await getTrades(request, env, url);
      if (url.pathname === "/api/participants") return await getParticipants(request, env, url);
      if (url.pathname === "/api/quotes") return await getQuotes(request, env, url);
      if (url.pathname === "/api/quote") return await getQuote(request, env, url);
      if (url.pathname === "/api/dividends") return await getDividends(request, env, url);
      return errorResponse(request, "Маршрут не найден.", 404);
    } catch (error) {
      console.error("MOEX Paper Portfolio Worker error:", error);
      return errorResponse(request, "Внутренняя ошибка API. Проверьте логи Worker в Cloudflare.", 500);
    }
  },
};
