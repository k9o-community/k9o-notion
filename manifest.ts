/**
 * notion: four Notion calls for operators, and a read-only sync status page for the Console.
 *
 * The operator binds a Notion integration token to the `notion-api` role in the Console; the extension holds no credential
 * and runs no OAuth. Each outbound route makes one Notion call through the platform's egress on that role (`credentials.send`):
 * create a page, update a page's properties, append blocks to a page, and query a database one page at a time. The query is
 * the only read: nothing polls Notion and nothing runs on a schedule. The sandbox function `host` serves the status route and
 * the outbound routes.
 *
 * Surfaces:
 *   - Console page `/extensions-admin/notion/workspaces/:workspace_id/state`: read-only connection and sync state, framed as
 *     an iframe on the Console's tokens.
 *   - Runtime API (OpenAPI spec at ./openapi.yaml): `GET /sync/status` and the four outbound routes.
 *
 * Schema (k9o_<proj_id>_ext_notion):
 *   - notion_rate_counters: calls made in a minute, for `outbound_api_rate_limit_per_minute`
 *   - notion_events, notion_pages, notion_databases, notion_database_rows, notion_comments, notion_polling_cursor,
 *     notion_sync_state: tables that nothing in the served function writes
 */

import type { Manifest } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

export const NOTION_ROLE = "notion-api";

export const manifest: Manifest = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "notion",
  name: "Notion",
  version: "2.1.2",
  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev"
  },
  description:
    "Four Notion calls for operators: create a page, update a page's properties, append blocks to a page, and query a database one page at a time. A read-only sync status page for the Console. The credential is bound in the Console; the extension holds none.",
  // The extension holds no Notion credential. The operator binds a Notion integration token to this role in the Console; core
  // adds it to each request and checks the destination.
  requires: [{ role: NOTION_ROLE, shape: "bearer", issuer: "notion", destination_hosts: ["api.notion.com"] }],

  // Read per call from this install's own settings (`GET /config`); a setting that cannot be read refuses the call.
  install_config: [
    {
      key: "outbound_api_rate_limit_per_minute",
      label: "Notion calls per minute",
      description: "The most Notion calls this install makes in one minute. Calls over the limit are refused without being sent. -1 turns the limit off.",
      type: "integer",
      default: 180,
      min: 1,
      max: 100000,
      sentinels: [-1],
      protected: true,
    },
  ],

  permissions: [
    // The outbound calls: core adds the credential and checks the destination.
    { domain: "egress", action: "authenticated_send", qualifier: [NOTION_ROLE] },
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
    // The call counter (notion_rate_counters) is written through the extension's own tables.
    { domain: "tables", action: "write", qualifier: "_self" },
  ],
  external_endpoints: [
    {
      method: "GET",
      path: "/sync/status",
      auth: "operator-jwt",
      min_role: "PROJECT_VIEWER",
      description: "Connection and sync state of one Notion workspace for the Console page: counts, events by type. Makes no Notion call.",
    },
    {
      method: "POST",
      path: "/pages",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Create a page under a database or a page, from properties and optional blocks. One Notion call.",
    },
    {
      method: "POST",
      path: "/pages/:page_id/update",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Update the properties of a page. One Notion call. Archiving, icon and cover are not accepted.",
    },
    {
      method: "POST",
      path: "/pages/:page_id/blocks",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Append up to 100 blocks to a page, optionally after a block. One Notion call.",
    },
    {
      method: "POST",
      path: "/databases/:database_id/query",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Query a database with an optional filter and sorts and read one page of rows (at most 100). One Notion call.",
    },
  ],
  surfaces: {
    // The Console frames one page (`bun run build:iframe` -> static/iframe/console/); the Console owns connect and install.
    console: {
      routes: ["/extensions-admin/notion/workspaces/:workspace_id/state"],
      // The platform validator still requires a non-empty `bundle` (as in k9o-stripe); the page is the iframe below.
      bundle: "./dist/console.js",
      iframe_path: "iframe/console/index.html",
    },
    // `function` names the sandbox function that serves the BFF routes.
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Serves the Console page's sync status route and the four outbound Notion routes; writes only the call counter.",
        },
      ],
    },
  },
  schema: {
    tables: [
      "notion_events",
      "notion_pages",
      "notion_databases",
      "notion_database_rows",
      "notion_comments",
      "notion_polling_cursor",
      "notion_sync_state",
      "notion_rate_counters",
    ],
    migrations: "./migrations/",
  },
  // Personal data, one entry per table. No table keeps a person's name, email or id, or the text of a page
  // or comment. Note: notion_pages, notion_databases and notion_database_rows
  // keep `title`, text a person typed, and have no column naming who wrote it, so no subject column can be declared.
  personal_data: [
    { table: "notion_pages", no_personal_data: true },
    { table: "notion_databases", no_personal_data: true },
    { table: "notion_database_rows", no_personal_data: true },
    { table: "notion_comments", no_personal_data: true },
    { table: "notion_events", no_personal_data: true },
    { table: "notion_polling_cursor", no_personal_data: true },
    { table: "notion_sync_state", no_personal_data: true },
    { table: "notion_rate_counters", no_personal_data: true },
  ],
  attribution: {
    built_by: "kilimanjaro",
    featured: true,
  },
  listing: {
    tagline: "Create and update Notion pages, and query databases.",
    documentation_url: "https://github.com/k9o-community/k9o-notion/docs/",
    description: `**Four Notion calls for operators, and a read-only sync status page for the Console.** Operators with the project role PROJECT_ADMIN can create a page under a database or a page, update a page's properties, append blocks to a page, and query a database one page at a time.

You bind a Notion integration token to the \`notion-api\` role in the Console; the extension never holds it. The integration reaches only the pages and databases that are shared with it in Notion, and this extension can create and change pages and append blocks in them. Each route makes one Notion call through the platform's credential egress, builds the request only from the fields the route lists, within the limits set in the route, and answers ids, addresses, times and a reduced set of property values only. Property values are text, number, select, multi-select, date, checkbox, url and status; people, files, relations and formulas are not accepted or returned. A page cannot be archived through this extension, and icons and covers are not accepted.

A database query returns one page of rows (50 by default, at most 100) with a cursor for the next page; nothing polls Notion or runs on a schedule. **Notion calls per minute** (180 by default, -1 for no limit) caps what this install sends; calls over the limit are refused without being sent.

The Console page shows counts and the polling cursor for a workspace from the tables in your project. The extension keeps no page text and creates the tables \`notion_events\`, \`notion_pages\`, \`notion_databases\`, \`notion_database_rows\`, \`notion_comments\`, \`notion_polling_cursor\`, \`notion_sync_state\` and \`notion_rate_counters\`.`,
    categories_secondary: ["knowledge-management", "productivity", "documentation"],
    keywords: ["notion", "pages", "databases", "knowledge-base", "notes", "wiki"],
    // videoUrl is not declared.
  } as Manifest["listing"] & {
    readonly appIconUrl?: string;
    readonly bannerUrl?: string;
    readonly previewUrls?: readonly string[];
  },
};
