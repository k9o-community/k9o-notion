# Notion

Notion gives operators four calls to a Notion workspace: create a page, update a page's properties, append blocks to a page, and query a database one page at a time. It also shows a read-only sync status page in the Console. It connects to Notion (`api.notion.com`). Every request goes through the platform's credential send, with the integration token you bind in the Console. The extension never holds the token.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

1. Install the extension in your project ([section 4](#4-install-and-configure)). The install creates its tables.
2. Bind the `notion-api` credential to the install in the Console, using a Notion integration token ([section 3](#3-requirements)). Share the pages and databases you want to reach with the integration in Notion.
3. Install the client: `npm install @k9o/core`.

Call Notion through the extension's handle. This example reads every row of a database, one page per request, and prints the refusal when a call is refused. It needs a caller with the `PROJECT_ADMIN` role.

`snippets/illustrative/query-database.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
// Read every row of a Notion database, one page per request.
// Needs a caller with the PROJECT_ADMIN role.
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const notion = k9o.extensions.get("notion");

try {
  let start_cursor: string | undefined;
  do {
    const page = await notion.databases.query({
      databaseId: "<database-id>",
      body: {
        page_size: 50,
        ...(start_cursor !== undefined ? { start_cursor } : {}),
      },
    });
    for (const row of page.rows) console.log(row.id, row.properties);
    start_cursor = page.has_more ? page.next_cursor : undefined;
  } while (start_cursor !== undefined);
} catch (error) {
  // A refused call, for example credential_not_bound or a rate limit, rejects. Nothing was sent to Notion.
  console.log(`Notion call refused: ${error instanceof Error ? error.message : error}`);
}
```

The answer is `200` with `rows`, `has_more` and `next_cursor`. The [usage guide](usage-guide.md#2-create-a-page-in-a-database) creates a page and reads the sync state. More files are in [snippets/](snippets/).

## 2. What it does and does not do

It does:

- Create a page under a database or a page (`POST /pages`), update a page's properties (`POST /pages/:page_id/update`), append blocks to a page (`POST /pages/:page_id/blocks`) and query a database (`POST /databases/:database_id/query`). Each makes one Notion call.
- Build each Notion request only from the fields the route lists, within the limits in [section 7](#7-limits), and answer ids, page addresses, times and a reduced set of property values only.
- Count the calls an install makes in a minute and refuse calls over the ceiling you set.
- Serve one route for the Console, `GET /sync/status`, which reads the extension's own tables and returns counts of pages, databases, database rows and comments, the cursor, and events by type for one workspace. It calls Notion nowhere.
- Create eight tables in your project when it is installed ([section 6](#6-what-it-stores-and-where-it-sends-data)).

It does not:

- Poll Notion, run on a schedule or read more than one page of a database per call. The caller asks for the next page with the cursor from the answer.
- Archive a page, or accept an icon or a cover.
- Accept or return people, files, relation, formula or rollup properties, or who created or last edited a row.
- Receive webhooks. Notion offers none to public integrations, and the manifest declares no webhook path.
- Keep page text. No table has a column for page content, comment text or database row properties.
- Hold a Notion token. The platform attaches the credential to each request it sends.
- Take the destination, a header or a setting from a request body.

Each route, the role it needs and the Notion call it makes:

| Route | Role | Notion call |
|---|---|---|
| `POST /pages` | `PROJECT_ADMIN` | `POST /v1/pages` |
| `POST /pages/:page_id/update` | `PROJECT_ADMIN` | `PATCH /v1/pages/{id}` |
| `POST /pages/:page_id/blocks` | `PROJECT_ADMIN` | `PATCH /v1/blocks/{id}/children` |
| `POST /databases/:database_id/query` | `PROJECT_ADMIN` | `POST /v1/databases/{id}/query` |
| `GET /sync/status` | `PROJECT_VIEWER` | none |

## 3. Requirements

- An operator token with the `PROJECT_ADMIN` role for the four Notion routes, and `PROJECT_VIEWER` or higher for `GET /sync/status`.
- The credential role `notion-api` (bearer token, issuer `notion`, destination host `api.notion.com`) bound to the install in the Console. Without it, a Notion route answers `409` `K9O_STATE_CONFLICT` with reason `credential_not_bound` and sends nothing.
- A Notion integration token. The integration reaches only the pages and databases that are shared with it in Notion, and this extension can create and change pages and append blocks in them.
- The grant `egress authenticated_send notion-api`, and permissions on the extension's own tables: `read`, `schema`, `write`.

## 4. Install and configure

Installing the extension creates the tables by migration. Binding the `notion-api` credential is done in the Console.

One setting, **Notion calls per minute** (`outbound_api_rate_limit_per_minute`): the most Notion calls this install makes in one minute. The default is 180, the range is 1 to 100,000, and -1 turns the limit off. It is a protected setting, so a change needs a fresh step-up. Calls over the limit are refused without being sent.

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| `409` `K9O_STATE_CONFLICT`, reason `credential_not_bound` | No Notion credential is bound to the install. | Bind the `notion-api` role in the Console. |
| `404` `NOTION_OBJECT_NOT_FOUND` | The page, block or database does not exist, or it is not shared with the integration. | Share it with the integration in Notion. |
| `400` `INVALID_REQUEST_BODY` | A field is missing, over a limit, or a property or block type is not accepted. The message names the field. | Fix the request. Nothing was sent. |
| `400` `K9O_VALIDATION_ERROR` | Notion did not accept the request, for example a property name the database does not have. | Check the names against the database. Notion's own message is not passed on. |
| `503` `NOTION_API_RATE_LIMITED` | Notion's rate limit was reached. | Try again later. |
| `429` `K9O_RATE_LIMITED` | The install's per-minute ceiling is reached. | Wait for the next minute or raise the setting. |
| `503` `settings_unavailable` | The install's settings could not be read. | Try again; check the install. |
| `503` `rate_counter_unavailable` | The call counter could not be read or written. | Try again. |
| `502` `K9O_UPSTREAM_UNAVAILABLE` with a status | Notion refused or failed the call (for example 401 or 403 for a token the integration lost). | Check the integration and the bound token. |
| `200` with `recorded` `false` on `/sync/status` | No `notion_sync_state` or `notion_polling_cursor` row has that `workspace_id`. | Nothing in the served function writes these rows; check the id. |

## 6. What it stores and where it sends data

**Stores**, in eight tables of your project: `notion_rate_counters` (the calls made in a minute, written by the routes), and seven tables that nothing in the served function writes: `notion_events`, `notion_pages`, `notion_databases`, `notion_database_rows`, `notion_comments`, `notion_polling_cursor` and `notion_sync_state`. None holds page text, a property value or a credential.

**Sends**: each Notion route sends one request to Notion through the platform's credential send. The request goes to `api.notion.com`, the one host the credential is bound to, and the platform checks it and attaches the credential. The body is built from the fields the route lists.

After each call the extension records an audit event with the route name and the status class (`2xx`, `4xx`, `5xx`, or `unsent`), never an id or content.

## 7. Limits

Limits marked "Notion's" are Notion's own; the others are this extension's.

| Limit | Value |
|---|---|
| Properties in one create or update | at most 50; a name of 1 to 100 characters |
| Text in one rich text item; items in one text value | 2,000 characters; 100 (Notion's) |
| Blocks in one request, children counted; nesting | at most 100; 2 levels |
| Database query filter | an object of at most 8,192 bytes and 4 levels of nested objects |
| Database query sorts | at most 4 |
| Rows in one query answer | 1 to 100, default 50 |
| A request to a route | at most 1 MiB |
| Rows read per page; pages per count, `GET /sync/status` | 1,000; 10 |
| Counts, `GET /sync/status` | exact up to 10,000 rows a table, then 10,000 |

## 8. Placeholders

| Placeholder | Meaning | Where to find it |
|---|---|---|
| `<gateway-url>`, `<project-slug>` | The project's gateway URL and slug. | Given by the platform for your project. |
| `<org-slug>` | The slug of your organization. | The Console, in the project settings. |
| `K9O_API_KEY` | The environment variable that holds your project API key. | Created by a project administrator in the Console. |
| `<operator-token>` | An operator token with the role the call needs (`PROJECT_ADMIN` for the Notion routes, `PROJECT_VIEWER` or higher for the sync state). | Created for your project by an administrator. |
| `<workspace-id>` | The Notion workspace id as stored in `notion_sync_state.workspace_id`. | The `notion_sync_state` table. |
| `<database-id>`, `<page-id>` | A Notion database or page id (32 hexadecimal characters, dashes allowed, lower case). | Notion, in the address of the database or page. |

## 9. Where to go next

- [Usage guide](usage-guide.md): query a database, create a page, read the sync state.
- [API reference](api-reference.md): the routes, tables, settings and errors.
- [Snippets](snippets/): the code files the pages quote.
