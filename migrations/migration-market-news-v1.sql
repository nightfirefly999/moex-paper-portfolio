CREATE TABLE IF NOT EXISTS market_news (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  link TEXT NOT NULL UNIQUE,
  published_at TEXT,
  category TEXT NOT NULL DEFAULT 'Новости Московской биржи',
  source TEXT NOT NULL DEFAULT 'MOEX',
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_market_news_published_at ON market_news(published_at DESC);
