CREATE TABLE IF NOT EXISTS catalog_items (
  row_num INTEGER NOT NULL,
  number TEXT NOT NULL,
  compact TEXT NOT NULL,
  suffix9 TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  quantity TEXT,
  location TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_catalog_compact ON catalog_items(compact);
CREATE INDEX IF NOT EXISTS idx_catalog_suffix9 ON catalog_items(suffix9);

CREATE TABLE IF NOT EXISTS change_requests (
  id TEXT PRIMARY KEY NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_requests_status ON change_requests(status);
