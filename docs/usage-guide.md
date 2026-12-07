# Notion usage guide

Three tasks. The routes are in the [API reference](api-reference.md); the placeholders are in the [README](README.md#8-placeholders). Each snippet calls the extension through its handle, `k9o.extensions.get("notion")` on the `@k9o/core` client. The Notion operations need a caller with the `PROJECT_ADMIN` role; the sync state needs `PROJECT_VIEWER` or higher. The handle method is the name the operation declares as `x-k9o-method` in `openapi.yaml`, written `<group>.<verb>`: `databases.query`, `pages.create`, `pages.update`, `pages.appendBlocks` and `sync.status`. The input object holds each path parameter under its camelCase name as a string (`database_id` is `databaseId`), the query parameters under `query` and the body fields under `body`, and no other key; the result holds the fields of its success answer. A handle method sends one request to the extension's declared route, with the caller's credential, and the gateway admits operator sessions only.

## Contents

1. [Query a database](#1-query-a-database)
2. [Create a page in a database](#2-create-a-page-in-a-database)
3. [Read the sync state of a workspace](#3-read-the-sync-state-of-a-workspace)

## 1. Query a database

**Goal**: read rows from a Notion database, one page at a time.

**Before you start**: the `notion-api` role is bound to the install in the Console, and the database is shared with the integration in Notion. You know the database id.

1. Send `POST /databases/<database-id>/query` with the filter, sorts and `page_size` you want, all optional.
2. If the answer has `has_more` `true`, send the same request again with `start_cursor` set to `next_cursor`.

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

The same call with curl:

`snippets/illustrative/query-database.sh`

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
# Read one page of rows from a Notion database. To read the next page, send the same request with start_cursor set to the next_cursor of the answer.
# Needs a caller with the PROJECT_ADMIN role.
curl -X POST "<gateway-url>/@<project-slug>/extensions/notion/api/databases/<database-id>/query" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{ "page_size": 50 }'
```

**Check**: `200` with `rows`, `has_more` and `next_cursor`. People and file properties are not in the rows.

**When it goes wrong**: `404 NOTION_OBJECT_NOT_FOUND` (the database is not shared with the integration); `409 K9O_STATE_CONFLICT` (no credential bound); `429 K9O_RATE_LIMITED` (the per-minute ceiling).

## 2. Create a page in a database

**Goal**: add a row to a Notion database.

**Before you start**: as above. The property names must match the database's own.

1. Send `POST /pages` with `parent_database_id` and `properties`. The title property takes `{ "title": [ { "text": { "content": "..." } } ] }`.

`snippets/illustrative/create-page.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
// Create a page in a Notion database.
// Needs a caller with the PROJECT_ADMIN role.
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const notion = k9o.extensions.get("notion");

try {
  const page = await notion.pages.create({
    body: {
      parent_database_id: "<database-id>",
      properties: {
        Name: { title: [{ text: { content: "Weekly notes" } }] },
        Done: { checkbox: false },
      },
      children: [{ type: "paragraph", paragraph: { rich_text: [{ text: { content: "Agenda" } }] } }],
    },
  });
  console.log(page.id, page.url);
} catch (error) {
  // A property or type the extension does not accept rejects before anything is sent to Notion.
  console.log(`Notion call refused: ${error instanceof Error ? error.message : error}`);
}
```

The same call with curl:

`snippets/illustrative/create-page.sh`

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
# Create a page in a Notion database.
# Needs a caller with the PROJECT_ADMIN role.
curl -X POST "<gateway-url>/@<project-slug>/extensions/notion/api/pages" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "parent_database_id": "<database-id>",
    "properties": {
      "Name": { "title": [ { "text": { "content": "Weekly notes" } } ] },
      "Done": { "checkbox": false }
    },
    "children": [
      { "type": "paragraph", "paragraph": { "rich_text": [ { "text": { "content": "Agenda" } } ] } }
    ]
  }'
```

**Check**: `201` with `id`, `created_time` and, for an address on notion.so, `url`.

**When it goes wrong**: `400 INVALID_REQUEST_BODY` (a field or type is not accepted; the message names it, nothing was sent); `400 K9O_VALIDATION_ERROR` (Notion did not accept the request, for example an unknown property name).

## 3. Read the sync state of a workspace

**Goal**: see how many pages, databases, rows and comments are stored for a Notion workspace.

**Before you start**: the extension is installed in the project, so its tables exist. You know the workspace id. The running function reads these tables and does not fill them, so counts above zero need rows written by something else.

1. Send `GET /sync/status?workspaceId=<workspace-id>`.

`snippets/illustrative/read-sync-status.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
// Read the sync state of one Notion workspace.
// Needs a caller with the PROJECT_VIEWER role or higher.
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const notion = k9o.extensions.get("notion");

try {
  const state = await notion.sync.status({ query: { workspaceId: "<workspace-id>" } });
  // `recorded: false` means no sync row exists for this workspace; every count is then 0.
  if (!state.recorded) {
    console.log("No sync recorded for this workspace.");
  } else {
    console.log(state.workspace_name, state.page_count, state.database_count, state.database_row_count, state.comment_count);
    for (const t of state.per_event_type) console.log(t.event_type, t.events_consumed, t.last_event_at);
  }
} catch (error) {
  // invalid_request: workspaceId is missing or empty.
  console.log(`Error: ${error instanceof Error ? error.message : error}`);
}
```

The same call with curl:

`snippets/illustrative/read-sync-status.sh`

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
# Read the sync state of one Notion workspace.
# Needs a caller with the PROJECT_VIEWER role or higher.
curl -X GET "<gateway-url>/@<project-slug>/extensions/notion/api/sync/status?workspaceId=<workspace-id>" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Accept: application/json"
```

The Console page makes this call for you at `/extensions-admin/notion/workspaces/:workspace_id/state`.

**Check**: `200` with `recorded`, the counts and `per_event_type`. Times are epoch seconds.

**When it goes wrong**: `400 invalid_request` (no `workspaceId`); `recorded` `false` (no row for that id in `notion_sync_state` or `notion_polling_cursor`).

## More operations

| Operation | Route | Platform SDK | curl |
|---|---|---|---|
| `pages.update` | `POST /pages/{page_id}/update` | [SDK](snippets/illustrative/pages-update.ts) | [curl](snippets/illustrative/pages-update.sh) |
| `pages.appendBlocks` | `POST /pages/{page_id}/blocks` | [SDK](snippets/illustrative/pages-append-blocks.ts) | [curl](snippets/illustrative/pages-append-blocks.sh) |
