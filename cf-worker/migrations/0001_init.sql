-- Yasuser D1 schema
-- Supports both newly generated obfuscated Base62 short codes and migrated historical short codes.

CREATE TABLE IF NOT EXISTS urls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  short TEXT NOT NULL UNIQUE,
  hash TEXT NOT NULL UNIQUE,
  original TEXT NOT NULL,
  is_custom INTEGER NOT NULL DEFAULT 0,
  expire_at INTEGER, -- Unix timestamp in milliseconds; NULL means never expires
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_urls_expire_at ON urls(expire_at);

CREATE TABLE IF NOT EXISTS stats (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO stats (key, value) VALUES ('seq', 100);
INSERT OR IGNORE INTO stats (key, value) VALUES ('shortened', 0);
INSERT OR IGNORE INTO stats (key, value) VALUES ('visited', 0);
