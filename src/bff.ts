/**
 * k9o-notion: BFF handler for the Console iframe, `GET /sync/status`.
 *
 * It calls Notion nowhere. It reads this extension's own tables through the project tables client, and builds the
 * response field by field from an allowlist: from `notion_sync_state` only the workspace id, its name and the install
 * time are selected, so the access-token ciphertext, its key id, the bot id and the icon never leave here. Query strings
 * and bodies are never logged.
 *
 * Nothing the served function runs writes `notion_sync_state` or `notion_polling_cursor`. Until something does, a workspace has
 * no row and the route answers `recorded: false` rather than inventing a state.
 *
 * The outbound routes are in src/routes.ts. There is no backfill, token-check, install, uninstall or comment route.
 */
import type { BffHandler, BffNamespace } from "@k9o/extension-runtime";
import { createExtensionClient } from "@k9o/extension-runtime";

export const SYNC_STATUS_PATH = "/sync/status";

/** Rows read per page and pages read per count. Counts are exact up to PAGE_SIZE * MAX_PAGES rows per table. */
const PAGE_SIZE = 1000;
const MAX_PAGES = 10;

/** The slice of `k9o.tables` this handler reads (structural; the real client also returns a page cursor). */
export type BffTables = {
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: {
      select?: string[];
      order?: Array<{ field: string; dir: "asc" | "desc" }>;
      limit?: number;
      cursor?: string;
    },
  ): Promise<{ rows: Array<Record<string, unknown>>; cursor?: string | null }>;
};

export type PerEventTypeView = { event_type: string; events_consumed: number; last_event_at?: number };

/** What the page reads. Times are epoch seconds. */
export type SyncStatusView = {
  workspace_id: string;
  /** False when no sync state or polling cursor row exists for the workspace; the counts below are then zero. */
  recorded: boolean;
  workspace_name: string;
  installed_at?: number;
  last_polled_at?: number;
  /** ISO time of the latest edit seen, as stored. */
  polling_cursor?: string;
  page_count: number;
  database_count: number;
  database_row_count: number;
  comment_count: number;
  per_event_type: PerEventTypeView[];
};

function reply(status: number, code: string, message: string) {
  return { status, body: { code, message } };
}

function firstQuery(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" ? s.trim() : "";
}

/** Reads rows matching the workspace page by page, keeping only the selected columns, up to the page cap. */
async function scan(
  tables: BffTables,
  table: string,
  workspaceId: string,
  select: string[],
  order?: Array<{ field: string; dir: "asc" | "desc" }>,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await tables.query(table, { workspace_id: workspaceId }, {
      select,
      limit: PAGE_SIZE,
      ...(order !== undefined ? { order } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    // A gateway that ignores the filter must not count another workspace's rows.
    for (const r of res.rows) if (r["workspace_id"] === workspaceId) out.push(r);
    if (res.cursor === undefined || res.cursor === null || res.cursor === "" || res.rows.length === 0) break;
    cursor = res.cursor;
  }
  return out;
}

function toMs(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

const toSec = (v: unknown): number | undefined => {
  const ms = toMs(v);
  return ms === undefined ? undefined : Math.floor(ms / 1000);
};

/** Builds the view the Console page reads, from the workspace's own rows only. Never returns a stored row as is. */
export async function buildSyncStatus(tables: BffTables, workspaceId: string): Promise<SyncStatusView> {
  const [states, cursors] = await Promise.all([
    scan(tables, "notion_sync_state", workspaceId, ["workspace_id", "workspace_name", "installed_at"]),
    scan(tables, "notion_polling_cursor", workspaceId, ["workspace_id", "last_edited_cursor", "last_polled_at"]),
  ]);
  const state = states[0];
  const cursor = cursors[0];

  if (state === undefined && cursor === undefined) {
    return {
      workspace_id: workspaceId,
      recorded: false,
      workspace_name: "",
      page_count: 0,
      database_count: 0,
      database_row_count: 0,
      comment_count: 0,
      per_event_type: [],
    };
  }

  const [pages, databases, dbRows, comments, events] = await Promise.all([
    scan(tables, "notion_pages", workspaceId, ["workspace_id", "page_id"]),
    scan(tables, "notion_databases", workspaceId, ["workspace_id", "database_id"]),
    scan(tables, "notion_database_rows", workspaceId, ["workspace_id", "row_page_id"]),
    scan(tables, "notion_comments", workspaceId, ["workspace_id", "comment_id"]),
    scan(tables, "notion_events", workspaceId, ["workspace_id", "event_type", "polled_at"], [{ field: "polled_at", dir: "desc" }]),
  ]);

  const byType = new Map<string, { n: number; last?: number }>();
  for (const e of events) {
    const type = typeof e["event_type"] === "string" ? e["event_type"] : "";
    if (type === "") continue;
    const at = toMs(e["polled_at"]);
    const cur = byType.get(type) ?? { n: 0 };
    cur.n += 1;
    if (at !== undefined && (cur.last === undefined || at > cur.last)) cur.last = at;
    byType.set(type, cur);
  }
  const per_event_type: PerEventTypeView[] = [...byType.entries()]
    .sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .map(([event_type, v]) => ({
      event_type,
      events_consumed: v.n,
      ...(v.last !== undefined ? { last_event_at: Math.floor(v.last / 1000) } : {}),
    }));

  const installed_at = toSec(state?.["installed_at"]);
  const last_polled_at = toSec(cursor?.["last_polled_at"]);
  const polling_cursor = typeof cursor?.["last_edited_cursor"] === "string" && cursor["last_edited_cursor"] !== "" ? cursor["last_edited_cursor"] : undefined;

  return {
    workspace_id: workspaceId,
    recorded: true,
    workspace_name: typeof state?.["workspace_name"] === "string" ? state["workspace_name"] : "",
    ...(installed_at !== undefined ? { installed_at } : {}),
    ...(last_polled_at !== undefined ? { last_polled_at } : {}),
    ...(polling_cursor !== undefined ? { polling_cursor } : {}),
    page_count: pages.length,
    database_count: databases.length,
    database_row_count: dbRows.length,
    comment_count: comments.length,
    per_event_type,
  };
}

export type BffDeps = {
  /** Builds the tables client for one dispatch from its `ctx.client`. */
  tablesFor: (ctx: Parameters<BffHandler>[1]) => BffTables;
};

export function makeBffHandlers(deps: BffDeps): { status: BffHandler } {
  const status: BffHandler = async (req, ctx) => {
    const workspaceId = firstQuery(req.query["workspaceId"]);
    if (workspaceId === "") return reply(400, "invalid_request", "workspaceId is required.");
    return { status: 200, body: await buildSyncStatus(deps.tablesFor(ctx), workspaceId) };
  };
  return { status };
}

/** Registers the Console BFF handlers. The paths are exactly the manifest's declared external endpoints. */
export function registerBff(bff: BffNamespace, extensionSlug: string): void {
  const { status } = makeBffHandlers({
    tablesFor: (ctx) =>
      createExtensionClient({
        context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? extensionSlug },
      }).tables as unknown as BffTables,
  });
  bff.handle(SYNC_STATUS_PATH, status);
}
