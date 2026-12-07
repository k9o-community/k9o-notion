/**
 * k9o-notion: what the extension keeps between invocations, in its own tables.
 *
 * A scheduled tick is a fresh, stateless invocation: nothing survives in module memory. Progress lives here instead:
 *   - notion_polling_cursor: the search cursor and the rate-limit backoff;
 *   - notion_pages / notion_databases / notion_database_rows: the last_edited_time seen per entity, which is how a tick
 *     tells "created" (absent) from "updated" (older) from "unchanged" (equal);
 *   - notion_events: one row per (entity, last_edited_time), the idempotency ledger;
 *   - notion_comments: comment ids, so comment.created is emitted once;
 *   - notion_sync_state: the workspace row (no credential: the operator binds that to a role in the Console).
 *
 * What is written is ids, titles, timestamps and flags. No page body, no comment text and no property values are stored;
 * these tables are outside subject erasure.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import type { BackoffState, PolledEvent } from "./polling.ts";
import {
  extractCommentRow,
  extractDatabaseRow,
  extractDatabaseRowEntry,
  extractPageRow,
  notionFetch,
  type NotionComment,
} from "./polling.ts";
import type { AuthenticatedSender } from "./transport.ts";

export type Tables = ExtensionClient["tables"];

const CHUNK = 100;
const iso = (ms: number): string => new Date(ms).toISOString();
/** Notion and Postgres both give ISO-8601; normalise so string comparison is a time comparison. */
const normTime = (v: unknown): string => {
  const ms = typeof v === "string" || typeof v === "number" || v instanceof Date ? new Date(v).getTime() : Number.NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
};
const orNull = (v: string): string | null => (v === "" ? null : normTime(v) || null);

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

export type Workspace = { workspaceId: string; workspaceName: string };

/**
 * The workspace this install polls. One credential is one workspace, so the row is looked up first; only a missing row
 * costs a Notion call (`GET /users/me`). The workspace id is the integration's bot user id, which Notion keeps stable
 * for an integration; every table's `workspace_id` is that value.
 */
export async function ensureWorkspace(tables: Tables, sender: AuthenticatedSender): Promise<Workspace> {
  const { rows } = await tables.query("notion_sync_state", {}, { select: ["workspace_id", "workspace_name"], limit: 1 });
  const row = rows[0];
  if (row !== undefined && typeof row["workspace_id"] === "string" && row["workspace_id"] !== "") {
    return { workspaceId: row["workspace_id"], workspaceName: String(row["workspace_name"] ?? "") };
  }
  const me = (await notionFetch(sender, "/users/me")) as Record<string, unknown> | null;
  const botId = String(me?.["id"] ?? "");
  if (botId === "") throw new Error("k9o-notion: GET /users/me returned no bot id.");
  const bot = (me?.["bot"] as Record<string, unknown> | undefined) ?? {};
  const workspaceName = String(bot["workspace_name"] ?? "");
  await tables.upsert(
    "notion_sync_state",
    { workspace_id: botId, bot_id: botId, workspace_name: workspaceName },
    // A re-run keeps installed_at.
    { conflictTarget: ["workspace_id"], update: ["bot_id", "workspace_name"] },
  );
  return { workspaceId: botId, workspaceName };
}

// ---------------------------------------------------------------------------
// Cursor and backoff
// ---------------------------------------------------------------------------

export type CursorState = { lastEditedCursor: string; backoff: BackoffState };

export async function readCursor(tables: Tables, workspaceId: string): Promise<CursorState> {
  const { rows } = await tables.query(
    "notion_polling_cursor",
    { workspace_id: workspaceId },
    { select: ["last_edited_cursor", "backoff_until", "backoff_delay_ms"], limit: 1 },
  );
  const row = rows[0];
  if (row === undefined) return { lastEditedCursor: "", backoff: { delayMs: 0, resumeAtMs: 0 } };
  const until = row["backoff_until"] == null ? 0 : new Date(row["backoff_until"] as string).getTime();
  return {
    lastEditedCursor: normTime(row["last_edited_cursor"]),
    backoff: { delayMs: Number(row["backoff_delay_ms"] ?? 0) || 0, resumeAtMs: Number.isFinite(until) ? until : 0 },
  };
}

export async function writeCursor(
  tables: Tables,
  workspaceId: string,
  state: { lastEditedCursor: string; backoff: BackoffState },
  polledAtMs: number,
): Promise<void> {
  await tables.upsert(
    "notion_polling_cursor",
    {
      workspace_id: workspaceId,
      last_edited_cursor: state.lastEditedCursor,
      last_polled_at: iso(polledAtMs),
      backoff_until: state.backoff.resumeAtMs > 0 ? iso(state.backoff.resumeAtMs) : null,
      backoff_delay_ms: state.backoff.delayMs,
    },
    { conflictTarget: ["workspace_id"] },
  );
}

// ---------------------------------------------------------------------------
// What is already stored
// ---------------------------------------------------------------------------

const ENTITY_TABLES: ReadonlyArray<{ table: string; idColumn: string }> = [
  { table: "notion_pages", idColumn: "page_id" },
  { table: "notion_databases", idColumn: "database_id" },
  { table: "notion_database_rows", idColumn: "row_page_id" },
];

/** entity id -> stored last_edited_time (ISO), for the ids that are stored. */
export async function loadKnown(tables: Tables, workspaceId: string, ids: readonly string[]): Promise<Map<string, string>> {
  const known = new Map<string, string>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    for (const { table, idColumn } of ENTITY_TABLES) {
      const { rows } = await tables.query(
        table,
        { workspace_id: workspaceId, [idColumn]: chunk },
        { select: [idColumn, "last_edited_time"], limit: CHUNK },
      );
      for (const r of rows) {
        const id = String(r[idColumn] ?? "");
        const t = normTime(r["last_edited_time"]);
        if (id !== "" && t !== "") known.set(id, t);
      }
    }
  }
  return known;
}

/** comment id of the ids that are stored. */
export async function loadKnownComments(tables: Tables, workspaceId: string, ids: readonly string[]): Promise<Set<string>> {
  const known = new Set<string>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { rows } = await tables.query(
      "notion_comments",
      { workspace_id: workspaceId, comment_id: ids.slice(i, i + CHUNK) },
      { select: ["comment_id"], limit: CHUNK },
    );
    for (const r of rows) known.add(String(r["comment_id"] ?? ""));
  }
  return known;
}

// ---------------------------------------------------------------------------
// Writing a tick's events
// ---------------------------------------------------------------------------

function pageRow(ev: PolledEvent) {
  const r = extractPageRow(ev.workspaceId, ev.data);
  return {
    workspace_id: r.workspaceId,
    page_id: r.pageId,
    title: r.title,
    parent_type: r.parentType,
    parent_id: r.parentId,
    archived: r.archived,
    url: r.url,
    last_edited_time: orNull(r.lastEditedTime),
    created_time: orNull(r.createdTime),
    last_event_at: iso(ev.polledAtMs),
  };
}

function databaseRow(ev: PolledEvent) {
  const r = extractDatabaseRow(ev.workspaceId, ev.data);
  return {
    workspace_id: r.workspaceId,
    database_id: r.databaseId,
    title: r.title,
    parent_type: r.parentType,
    parent_id: r.parentId,
    archived: r.archived,
    url: r.url,
    last_edited_time: orNull(r.lastEditedTime),
    created_time: orNull(r.createdTime),
    last_event_at: iso(ev.polledAtMs),
  };
}

function databaseRowEntry(ev: PolledEvent) {
  const r = extractDatabaseRowEntry(ev.workspaceId, ev.data);
  return {
    workspace_id: r.workspaceId,
    row_page_id: r.rowPageId,
    database_id: r.databaseId,
    title: r.title,
    archived: r.archived,
    url: r.url,
    last_edited_time: orNull(r.lastEditedTime),
    created_time: orNull(r.createdTime),
    last_event_at: iso(ev.polledAtMs),
  };
}

function commentRow(ev: PolledEvent) {
  const r = extractCommentRow(ev.workspaceId, ev.data as NotionComment);
  return {
    workspace_id: r.workspaceId,
    comment_id: r.commentId,
    page_id: r.pageId,
    discussion_id: r.discussionId,
    created_time: orNull(r.createdTime),
    polled_at: iso(ev.polledAtMs),
  };
}

function eventRow(ev: PolledEvent) {
  return {
    event_key: `${ev.entityId}:${ev.lastEditedTime}`,
    event_type: ev.eventType,
    action: ev.action,
    entity_id: ev.entityId,
    entity_type: ev.entityType,
    is_database_row: ev.isDatabaseRow,
    workspace_id: ev.workspaceId,
    last_edited_time: normTime(ev.lastEditedTime),
    polled_at: iso(ev.polledAtMs),
  };
}

/**
 * Writes the rows for a tick's events: one batched upsert per table. Every write is keyed (event_key, the entity key,
 * comment_id), so running a tick twice writes the same rows. The comment events have no `notion_events` row: their key
 * is the comment id in `notion_comments`.
 */
export async function persistEvents(tables: Tables, events: readonly PolledEvent[]): Promise<void> {
  const pages: ReturnType<typeof pageRow>[] = [];
  const databases: ReturnType<typeof databaseRow>[] = [];
  const dbRows: ReturnType<typeof databaseRowEntry>[] = [];
  const comments: ReturnType<typeof commentRow>[] = [];
  const ledger: ReturnType<typeof eventRow>[] = [];
  for (const ev of events) {
    if (ev.eventType === "comment.created") {
      comments.push(commentRow(ev));
      continue;
    }
    ledger.push(eventRow(ev));
    if (ev.entityType === "database") databases.push(databaseRow(ev));
    else if (ev.isDatabaseRow) dbRows.push(databaseRowEntry(ev));
    else pages.push(pageRow(ev));
  }
  const write = async (table: string, rows: readonly object[], conflictTarget: string[]): Promise<void> => {
    for (let i = 0; i < rows.length; i += CHUNK) {
      await tables.upsert(table, rows.slice(i, i + CHUNK) as Record<string, unknown>[], { conflictTarget });
    }
  };
  await write("notion_events", ledger, ["event_key"]);
  await write("notion_pages", pages, ["workspace_id", "page_id"]);
  await write("notion_databases", databases, ["workspace_id", "database_id"]);
  await write("notion_database_rows", dbRows, ["workspace_id", "row_page_id"]);
  await write("notion_comments", comments, ["workspace_id", "comment_id"]);
}
