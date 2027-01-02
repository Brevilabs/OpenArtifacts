-- Only signed-out browser sessions need a row. Never store a bearer credential.
CREATE TABLE revoked_browser_sessions (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX revoked_browser_expiry ON revoked_browser_sessions(expires_at);

-- Old handoffs lack a parent session and must be requested again.
ALTER TABLE embed_handoffs ADD COLUMN session_id TEXT;
ALTER TABLE embed_handoffs ADD COLUMN token_expires_at INTEGER;
