-- k9o-notion — rollback initial schema.

DROP TABLE IF EXISTS notion_sync_state;
DROP TABLE IF EXISTS notion_polling_cursor;
DROP TABLE IF EXISTS notion_comments;
DROP TABLE IF EXISTS notion_database_rows;
DROP TABLE IF EXISTS notion_databases;
DROP TABLE IF EXISTS notion_pages;
DROP TABLE IF EXISTS notion_events;
