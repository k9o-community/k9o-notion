-- k9o-notion — initial schema (7 tables). One migration creating the final tables and columns (the earlier history, with its
-- rename of notion_search_cursor and its dropped columns, is squashed into it).
--
-- All tables live in the per-project extension schema k9o_<proj_id>_ext_notion
-- (declared by the platform applicator from manifest.schema.tables; this
-- migration creates them without the schema prefix — the applicator wraps
-- the migration with SET search_path).
--
-- Polling event ledger + 3 materialised entity tables (pages / databases /
-- database-row entries) + comments + polling cursor + sync state. No table holds page or comment text, a property snapshot
-- or a credential.

CREATE TABLE notion_events (
  event_key          TEXT PRIMARY KEY,             -- "<entity_id>:<last_edited_time>"; idempotency
  event_type         TEXT NOT NULL,                -- "page.created" | "page.updated" | "database.*" | "database_row.*"
  action             TEXT NOT NULL,                -- "created" | "updated"
  entity_id          TEXT NOT NULL,
  entity_type        TEXT NOT NULL,                -- "page" | "database"
  is_database_row    BOOLEAN NOT NULL DEFAULT false,
  workspace_id       TEXT NOT NULL,
  last_edited_time   TIMESTAMPTZ NOT NULL,
  polled_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX notion_events_by_workspace_polled
  ON notion_events (workspace_id, polled_at DESC);
CREATE INDEX notion_events_by_type
  ON notion_events (event_type, polled_at DESC);

CREATE TABLE notion_pages (
  workspace_id       TEXT NOT NULL,
  page_id            TEXT NOT NULL,               -- Notion UUID
  title              TEXT NOT NULL DEFAULT '',
  parent_type        TEXT NOT NULL DEFAULT '',    -- "workspace" | "page_id"
  parent_id          TEXT NOT NULL DEFAULT '',
  archived           BOOLEAN NOT NULL DEFAULT false,
  url                TEXT NOT NULL DEFAULT '',
  last_edited_time   TIMESTAMPTZ,
  created_time       TIMESTAMPTZ,
  last_event_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, page_id)
);

CREATE INDEX notion_pages_by_parent
  ON notion_pages (workspace_id, parent_id)
  WHERE parent_type != 'workspace';

CREATE TABLE notion_databases (
  workspace_id       TEXT NOT NULL,
  database_id        TEXT NOT NULL,               -- Notion UUID
  title              TEXT NOT NULL DEFAULT '',
  parent_type        TEXT NOT NULL DEFAULT '',    -- "workspace" | "page_id"
  parent_id          TEXT NOT NULL DEFAULT '',
  archived           BOOLEAN NOT NULL DEFAULT false,
  url                TEXT NOT NULL DEFAULT '',
  last_edited_time   TIMESTAMPTZ,
  created_time       TIMESTAMPTZ,
  last_event_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, database_id)
);

CREATE TABLE notion_database_rows (
  workspace_id         TEXT NOT NULL,
  row_page_id          TEXT NOT NULL,             -- Notion UUID of the row page
  database_id          TEXT NOT NULL,             -- parent database UUID
  title                TEXT NOT NULL DEFAULT '',
  archived             BOOLEAN NOT NULL DEFAULT false,
  url                  TEXT NOT NULL DEFAULT '',
  last_edited_time     TIMESTAMPTZ,
  created_time         TIMESTAMPTZ,
  last_event_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, row_page_id)
);

CREATE INDEX notion_database_rows_by_database
  ON notion_database_rows (workspace_id, database_id, last_edited_time DESC);

CREATE TABLE notion_polling_cursor (
  workspace_id           TEXT PRIMARY KEY,
  last_edited_cursor     TEXT NOT NULL DEFAULT '', -- ISO timestamp of latest seen last_edited_time
  last_polled_at         TIMESTAMPTZ,
  backoff_until          TIMESTAMPTZ,              -- a rate-limit backoff has to outlive the invocation that hit it
  backoff_delay_ms       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE notion_comments (
  workspace_id       TEXT NOT NULL,
  comment_id         TEXT NOT NULL,             -- Notion comment UUID
  page_id            TEXT NOT NULL,             -- Parent page UUID
  discussion_id      TEXT NOT NULL DEFAULT '',  -- Discussion thread UUID
  created_time       TIMESTAMPTZ,
  polled_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, comment_id)
);

CREATE INDEX notion_comments_by_page
  ON notion_comments (workspace_id, page_id, polled_at DESC);

CREATE TABLE notion_sync_state (
  workspace_id           TEXT PRIMARY KEY,
  bot_id                 TEXT NOT NULL DEFAULT '',
  workspace_name         TEXT NOT NULL DEFAULT '',
  workspace_icon         TEXT NOT NULL DEFAULT '',
  installed_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
