# Notion API reference

Every route, table, setting and error of Notion. For orientation, see the [README](README.md).

The manifest declares five routes and the function serves them. The URL of every route is `<gateway-url>/@<project-slug>/extensions/notion/api<path>`. The Console page calls `GET /sync/status` as the operator.

## Contents

1. [Functions](#1-functions)
2. [Routes](#2-routes)
3. [Tables](#3-tables)
4. [Schedules](#4-schedules)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

One sandbox function, `host` (Bun runtime, entry `function/main.ts`), serves the five routes. It registers no webhook path, no schedule and no hook.

The source also holds a polling cycle, a backfill and a token health check. The function does not import or call them, and no manifest entry reaches them, so they are not part of what the extension serves.

## 2. Routes

### The Notion routes

Four routes, each one Notion call through `credentials.send` on the `notion-api` role. All need an operator token with role `PROJECT_ADMIN` (the handler checks `PROJECT_ADMIN`, `ORG_ADMIN` or `ORG_OWNER` again). Nothing is retried. URL form: `<gateway-url>/@<project-slug>/extensions/notion/api<path>`.

| Route | Body fields (others are ignored) | Answer |
|---|---|---|
| `POST /pages` | `parent_database_id` or `parent_page_id` (exactly one), `properties`, `children` | `201` `{ id, url?, created_time }` |
| `POST /pages/:page_id/update` | `properties` (at least one) | `200` `{ id, last_edited_time, archived }` |
| `POST /pages/:page_id/blocks` | `blocks` (1 to 100), `after` | `200` `{ count, ids }` |
| `POST /databases/:database_id/query` | `filter`, `sorts`, `page_size` (1 to 100, default 50), `start_cursor` | `200` `{ rows, has_more, next_cursor }` |

**Ids.** `:page_id`, `:database_id`, the parent ids, `after` and the ids in answers are Notion ids: 32 lower-case hexadecimal characters, dashes allowed, matching `^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$`. A dot, two dots, a leading dot, a slash or a query cannot match, and is refused before any call. The pattern is this extension's; Notion's own id format has not been checked.

**Property values** (create, update and the query answer): `title`, `rich_text` (plain text only), `number`, `select`, `multi_select`, `date`, `checkbox`, `url` and `status`. A value has exactly one key, the property type:

| Type | Value |
|---|---|
| `title`, `rich_text` | a list of at most 100 items `{ "text": { "content": "..." } }`, content at most 2,000 characters. Links and annotations are not accepted. |
| `number` | a number, or `null` |
| `select` | `{ "name": "..." }` (1 to 100 characters), or `null` |
| `multi_select` | a list of at most 100 `{ "name": "..." }` |
| `date` | `{ "start", "end"?, "time_zone"? }` with ISO 8601 dates, or `null` |
| `checkbox` | `true` or `false` |
| `url` | an http or https address of at most 2,000 characters, or `null` |
| `status` | `{ "name": "..." }` |

Any other type (people, files, relation, formula, rollup, email, phone number and the rest) is refused with `400`.

**Blocks** (`children` of a create, `blocks` of an append): `paragraph`, `heading_1`, `heading_2`, `heading_3`, `bulleted_list_item`, `numbered_list_item`, `to_do` and `quote`, each with its content under a key of the same name: `{ "type": "paragraph", "paragraph": { "rich_text": [ { "text": { "content": "..." } } ] } }`. `to_do` also takes `checked`. A block may hold `children` of the same kinds, one level deep. A request holds at most 100 blocks, children counted. Other block types are refused.

**`POST /pages`.** Not accepted: `icon`, `cover`, and any field not listed. The answer's `url` is present only when it is an https address on `notion.so`.

**`POST /pages/:page_id/update`.** Sends the properties only. `archived`, `icon` and `cover` are not accepted and are ignored.

**`POST /databases/:database_id/query`.** The request to Notion carries `filter`, `sorts`, `page_size` and `start_cursor` and nothing else. It reads exactly one page: when Notion has more, the answer says `has_more` `true` with a `next_cursor`, and the caller sends it as `start_cursor`. Nothing loops and nothing polls.

- `filter`: an object of at most 8,192 bytes serialised and 4 levels of nested objects (arrays add no level). Notion's filter keys are not checked by this extension; a filter Notion does not understand comes back as `400` `K9O_VALIDATION_ERROR`.
- `sorts`: at most 4, each `{ "property": "<name>" }` or `{ "timestamp": "created_time" | "last_edited_time" }` with `"direction": "ascending" | "descending"`.
- `start_cursor`: `^[A-Za-z0-9_-]{1,200}$`.

Each row in `rows` is `{ id, url?, created_time, last_edited_time, archived, properties }`. `properties` maps a property name to `{ type, value }` for the accepted types: text joined to plain text of at most 2,000 characters, the option name for `select` and `status`, a list of names for `multi_select`, `{ start, end, timeZone }` for `date`. People, created by, last edited by, files, relation, formula, rollup and every other type are left out. Every answer field that Notion does not return, or returns in an unexpected form, is `null` or left out.

Order of checks, each refusing before any Notion call: operator and role (`401`, `403`); the install settings (`503` `settings_unavailable`); the request (`400`); the per-minute counter (`429` `K9O_RATE_LIMITED`, or `503` `rate_counter_unavailable` when it cannot be read or written). A request that is refused does not use up the count.

- `POST /pages`: Handle method: `pages.create`
- `POST /pages/:page_id/update`: Handle method: `pages.update`
- `POST /pages/:page_id/blocks`: Handle method: `pages.appendBlocks`
- `POST /databases/:database_id/query`: Handle method: `databases.query`

**Examples**: `snippets/illustrative/query-database.ts` and `create-page.ts` (SDK), then `snippets/illustrative/query-database.sh` and `create-page.sh` (curl)

### `GET /sync/status` (Console)

Returns the sync state of one workspace, read from the extension's own tables. It calls Notion nowhere.

| | |
|---|---|
| Called by | operator token, the Console page |
| Needs | `PROJECT_VIEWER` or higher |
| Idempotent | yes (read only) |
| Limits | each table is read 1,000 rows a page, at most 10 pages |

URL: `<gateway-url>/@<project-slug>/extensions/notion/api/sync/status`.

Handle method: `sync.status`

**Input** (query)

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `workspaceId` | string | yes | | Trimmed. Empty is refused. |

**Output** (`200`)

| Field | Type | Notes |
|---|---|---|
| `workspace_id` | string | As sent. |
| `recorded` | boolean | `false` when neither `notion_sync_state` nor `notion_polling_cursor` has a row for the workspace; the counts are then 0 and `per_event_type` is empty. |
| `workspace_name` | string | From `notion_sync_state`; empty when there is none. |
| `installed_at` | integer | Epoch seconds. Present when stored. |
| `last_polled_at` | integer | Epoch seconds. Present when stored. |
| `polling_cursor` | string | The latest edit time seen, as stored. Present when not empty. |
| `page_count`, `database_count`, `database_row_count`, `comment_count` | integer | Rows of the workspace in each table. |
| `per_event_type` | array of object | `{ event_type, events_consumed, last_event_at? }` from `notion_events`, most events first, then by name. `last_event_at` is epoch seconds. |

No other column is returned. The answer is built field by field.

**Errors**

| Code | Status | When | What to do |
|---|---|---|---|
| `invalid_request` | 400 | `workspaceId` is missing or empty. | Pass it. |

An error answer here is `{ "code", "message" }`.

**Example**: `snippets/illustrative/read-sync-status.ts` (SDK), then `snippets/illustrative/read-sync-status.sh` (curl)

## 3. Tables

Eight tables of the extension in your project, created by its migrations: `20260516000001_init` creates seven, and `20261126100800_notion_outbound_counters` adds `notion_rate_counters`. The status route reads six and writes none.

| Table | Columns |
|---|---|
| `notion_rate_counters` | `minute_bucket` (bigint, primary key, whole minutes since the epoch), `count` (integer, default 0). Written by the four Notion routes; the bucket before the current one is removed after each counted call. |
| `notion_events` | `event_key` (text, primary key, `<entity_id>:<last_edited_time>`), `event_type`, `action`, `entity_id`, `entity_type`, `is_database_row` (boolean, default false), `workspace_id`, `last_edited_time` (timestamp), `polled_at` (timestamp, default now). Indexes on `(workspace_id, polled_at)` and `(event_type, polled_at)`. |
| `notion_pages` | `workspace_id`, `page_id`, `title`, `parent_type`, `parent_id`, `archived` (boolean), `url`, `last_edited_time`, `created_time`, `last_event_at`. Primary key `(workspace_id, page_id)`. |
| `notion_databases` | As `notion_pages` with `database_id`. |
| `notion_database_rows` | `workspace_id`, `row_page_id`, `database_id`, `title`, `archived`, `url`, `last_edited_time`, `created_time`, `last_event_at`. Primary key `(workspace_id, row_page_id)`. |
| `notion_comments` | `workspace_id`, `comment_id`, `page_id`, `discussion_id`, `created_time`, `polled_at`. Primary key `(workspace_id, comment_id)`. |
| `notion_polling_cursor` | `workspace_id` (primary key), `last_edited_cursor` (text), `last_polled_at`, `backoff_until` (timestamp), `backoff_delay_ms` (integer, default 0). |
| `notion_sync_state` | `workspace_id` (primary key), `bot_id`, `workspace_name`, `workspace_icon`, `installed_at` (default now). |

The seven tables other than `notion_rate_counters` are read by `GET /sync/status` and written by nothing in the served function.

## 4. Schedules

None declared. The polling cycle in the source has no schedule in the manifest.

## 5. Settings

One, protected, read per call from the install's own settings:

| Key | Type | Default | Notes |
|---|---|---|---|
| `outbound_api_rate_limit_per_minute` | integer | 180 | 1 to 100,000, or -1 for no ceiling. The most Notion calls this install makes in one minute. A request body never changes it. A value that cannot be read refuses the call. |

## 6. Events the extension writes

`extension.notion.outbound_call`, after each Notion call attempt: `{ route, status_class }`, where `route` is `pages.create`, `pages.update`, `pages.appendBlocks` or `databases.query` and `status_class` is `2xx`, `4xx`, `5xx` or `unsent`. Never an id, a path or content. A failed emit never changes the answer.

## 7. Errors

An error from a Notion route has the form `{ "error": { "code", "message", "context"? } }`. Notion's own text and codes are never passed on, and no `Retry-After` is.

| Code | Status | Meaning | Retry |
|---|---|---|---|
| `OPERATOR_REQUIRED` | 401 | No signed-in operator. | After signing in. |
| `FORBIDDEN` | 403 | The operator lacks `PROJECT_ADMIN`. | No. |
| `REQUEST_TOO_LARGE` | 413 | The body is over 1 MiB. | After a fix. |
| `INVALID_REQUEST_BODY` | 400 | A field is missing, over a limit, or not accepted; the message names it. Nothing was sent. | After a fix. |
| `settings_unavailable` | 503 | The install settings could not be read. Nothing was sent. | Yes. |
| `K9O_RATE_LIMITED` | 429 | The per-minute ceiling is reached. Nothing was sent. | Next minute. |
| `rate_counter_unavailable` | 503 | The call counter could not be read or written. Nothing was sent. | Yes. |
| `K9O_STATE_CONFLICT` | 409 | Reason `credential_not_bound`: no Notion credential is bound. Nothing was sent. | After binding. |
| `K9O_VALIDATION_ERROR` | 400 | Notion answered 400. | After a fix. |
| `NOTION_OBJECT_NOT_FOUND` | 404 | Notion answered 404. | After sharing the object with the integration. |
| `NOTION_API_RATE_LIMITED` | 503 | Notion answered 429. | Later. |
| `K9O_UPSTREAM_UNAVAILABLE` | 502 | Notion could not be reached, answered with another error (`context.status`: 401, 403, 409, 410, 5xx and the rest), or answered with something unreadable. | Depends on the status. |

`GET /sync/status` answers `invalid_request` (400) as shown above. The gateway answers `K9O_UNAUTHORIZED` and `K9O_FORBIDDEN` before a request reaches the extension.
