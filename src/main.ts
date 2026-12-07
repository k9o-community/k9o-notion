/**
 * k9o-notion: extension entrypoint.
 *
 * Every invocation is stateless: nothing here survives in module memory. The extension holds no Notion credential
 * (no token, ciphertext or reference); the operator binds the credential to the `notion-api` role in the Console and
 * every Notion request goes through the platform's authenticated send (src/transport.ts). Progress (search cursor,
 * rate-limit backoff, last_edited_time per entity, the event ledger) lives in the extension's own tables (src/store.ts).
 *
 * Poll flow (Notion has no webhooks for public integrations):
 *   1. A scheduled invocation calls tick().
 *   2. tick() resolves the workspace row, reads the cursor and any active backoff from notion_polling_cursor.
 *   3. searchModified() asks Notion for objects edited since the cursor.
 *   4. The stored last_edited_time of each result decides created / updated / unchanged (diffDetect).
 *   5. Rows and ledger entries are written first, the cursor last: a tick that dies midway repeats its work, and every
 *      write is keyed, so the repeat writes the same rows (at-least-once, idempotent).
 *
 * Outbound API: the typed notion* wrappers and queryNotion send through the same sender.
 */

import { createExtensionClient, type ExtensionClient } from "@k9o/extension-runtime";
import {
  searchModified,
  diffDetect,
  synthesiseEvent,
  extractPageRow,
  extractDatabaseRow,
  extractDatabaseRowEntry,
  notionFetch,
  advanceBackoff,
  clearBackoff,
  isBackedOff,
  fetchPageComments,
  extractCommentRow,
  type PolledEvent,
  type PageRow,
  type DatabaseRow,
  type DatabaseRowEntry,
  type BackoffState,
  type NotionSearchObject,
  type NotionComment,
  type CommentRow,
} from "./polling.ts";
import { NotionErrorCode } from "./errors.ts";
import {
  buildPollingCycleCompleted,
  buildRateLimitedBackoff,
} from "./audit.ts";
import {
  backfillTick,
  searchAllPages,
  type BackfillOptions,
  type BackfillResult,
} from "./backfill.ts";
import { senderFor, type AuthenticatedSender } from "./transport.ts";
import {
  ensureWorkspace,
  loadKnown,
  loadKnownComments,
  persistEvents,
  readCursor,
  writeCursor,
} from "./store.ts";

export type PollOptions = {
  /** Override current time for deterministic tests. */
  nowMs?: number;
  /** Max objects to process per poll cycle. Default 100. */
  pageSize?: number;
  /** Override the sender (tests). Default: the platform's credentials namespace. */
  sender?: AuthenticatedSender;
};

export type QueryNotionPayload = {
  /** API path relative to the Notion API root (e.g. "/pages/abc123"). */
  path: string;
  method?: string;
  body?: unknown;
};

// Re-exported for tests
export {
  searchModified,
  diffDetect,
  synthesiseEvent,
  extractPageRow,
  extractDatabaseRow,
  extractDatabaseRowEntry,
  notionFetch,
  advanceBackoff,
  clearBackoff,
  isBackedOff,
  fetchPageComments,
  extractCommentRow,
  backfillTick,
  searchAllPages,
};
export type {
  CommentRow,
  BackoffState,
  BackfillOptions,
  BackfillResult,
};

// ---------------------------------------------------------------------------
// tick: one poll cycle, stateless
// ---------------------------------------------------------------------------

/**
 * tick: execute one poll cycle and return the events it found.
 *
 * A fresh invocation per call: the cursor, backoff and "already seen" state come from the extension's tables and are
 * written back before the call returns. A second tick over unchanged data returns [].
 */
export async function tick(
  k9o: ExtensionClient = createExtensionClient(),
  opts: PollOptions = {},
): Promise<PolledEvent[]> {
  const sender = opts.sender ?? senderFor(k9o);
  const nowMs = opts.nowMs ?? Date.now();
  const cycleStartMs = Date.now();
  const tables = k9o.tables;

  const { workspaceId } = await ensureWorkspace(tables, sender);
  const state = await readCursor(tables, workspaceId);

  // A backoff set by an earlier invocation still holds.
  if (isBackedOff(state.backoff, nowMs)) return [];

  const searchOpts: { since?: string; pageSize?: number } = {};
  if (state.lastEditedCursor) searchOpts.since = state.lastEditedCursor;
  if (opts.pageSize !== undefined) searchOpts.pageSize = opts.pageSize;

  let results: NotionSearchObject[];
  try {
    results = (await searchModified(sender, searchOpts)).results;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === NotionErrorCode.NOTION_API_RATE_LIMITED) {
      const backoff = advanceBackoff(state.backoff, nowMs);
      // The backoff outlives this invocation, or the next tick would retry into the limit.
      await writeCursor(tables, workspaceId, { lastEditedCursor: state.lastEditedCursor, backoff }, nowMs);
      await buildRateLimitedBackoff(k9o.audit.emit.bind(k9o.audit), {
        workspaceId,
        backoffDelayMs: backoff.delayMs,
        resumeAtMs: backoff.resumeAtMs,
        path: "/search",
      }).catch(() => { /* non-fatal */ });
    }
    throw err;
  }

  const ids = results.map((o) => String(o["id"] ?? "")).filter((id) => id !== "");
  const known = await loadKnown(tables, workspaceId, ids);

  const events: PolledEvent[] = [];
  let newCursor = state.lastEditedCursor;

  for (const obj of results) {
    const entityId = String(obj["id"] ?? "");
    const lastEditedTime = String(obj["last_edited_time"] ?? "");
    if (!entityId || !lastEditedTime) continue;

    const diff = diffDetect(known.get(entityId), lastEditedTime);
    if (diff !== "unchanged") events.push(synthesiseEvent(workspaceId, obj, diff));
    if (!newCursor || lastEditedTime > newCursor) newCursor = lastEditedTime;
  }

  // Comment lifecycle: for each touched page, look for comments not yet stored.
  const touchedPageIds = events
    .filter((e) => e.entityType === "page" && !e.isDatabaseRow)
    .map((e) => e.entityId);

  for (const pageId of touchedPageIds) {
    let comments: Awaited<ReturnType<typeof fetchPageComments>>;
    try {
      comments = await fetchPageComments(sender, pageId);
    } catch {
      // Non-fatal: a comment fetch failure does not abort the cycle.
      continue;
    }
    const commentIds = comments.map((c) => String(c["id"] ?? "")).filter((id) => id !== "");
    const seen = await loadKnownComments(tables, workspaceId, commentIds);
    for (const comment of comments) {
      const commentId = String(comment["id"] ?? "");
      if (!commentId || seen.has(commentId)) continue;
      seen.add(commentId);
      events.push({
        eventType: "comment.created",
        entityId: commentId,
        entityType: "page",
        action: "created",
        isDatabaseRow: false,
        workspaceId,
        lastEditedTime: String(comment["created_time"] ?? ""),
        data: { ...comment, _parentPageId: pageId },
        polledAtMs: nowMs,
      });
    }
  }

  // Rows first, cursor last.
  await persistEvents(tables, events);
  await writeCursor(tables, workspaceId, { lastEditedCursor: newCursor, backoff: clearBackoff() }, nowMs);

  await buildPollingCycleCompleted(k9o.audit.emit.bind(k9o.audit), {
    workspaceId,
    objectsScanned: results.length,
    objectsChanged: events.filter((e) => e.eventType !== "comment.created").length,
    durationMs: Date.now() - cycleStartMs,
    cursorAdvanced: newCursor !== state.lastEditedCursor,
    newCursor,
  }).catch(() => { /* non-fatal */ });

  return events;
}

// ---------------------------------------------------------------------------
// processPolledEvent: extract materialised rows for a polled event
// ---------------------------------------------------------------------------

export function processPolledEvent(event: PolledEvent): {
  rawRow: PolledEvent;
  pageRow: PageRow | null;
  databaseRow: DatabaseRow | null;
  databaseRowEntry: DatabaseRowEntry | null;
  commentRow: CommentRow | null;
} {
  const workspaceId = event.workspaceId;
  return {
    rawRow: event,
    pageRow:
      event.entityType === "page" && !event.isDatabaseRow && event.eventType !== "comment.created"
        ? extractPageRow(workspaceId, event.data)
        : null,
    databaseRow:
      event.entityType === "database"
        ? extractDatabaseRow(workspaceId, event.data)
        : null,
    databaseRowEntry:
      event.entityType === "page" && event.isDatabaseRow
        ? extractDatabaseRowEntry(workspaceId, event.data)
        : null,
    commentRow:
      event.eventType === "comment.created"
        ? extractCommentRow(workspaceId, event.data as NotionComment)
        : null,
  };
}

// ---------------------------------------------------------------------------
// Outbound Notion REST API
// ---------------------------------------------------------------------------

/** queryNotion: an ad-hoc Notion REST call from a Workflow step, sent by the platform with the bound credential. */
export async function queryNotion(
  payload: QueryNotionPayload,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<unknown> {
  const fetchOpts: { method?: string; body?: unknown } = {};
  if (payload.method !== undefined) fetchOpts.method = payload.method;
  if (payload.body !== undefined) fetchOpts.body = payload.body;
  return notionFetch(senderFor(k9o), payload.path, fetchOpts);
}

// ---------------------------------------------------------------------------
// Credential health check (NOTION_OAUTH_REVOKED detection)
// ---------------------------------------------------------------------------

export type TokenHealthResult =
  | { healthy: true }
  | { healthy: false; code: "NOTION_OAUTH_REVOKED"; message: string };

/**
 * tokenHealthCheck: verify the bound credential is still accepted.
 *
 * Calls GET /v1/users/me. A 401 returns { healthy: false, code: "NOTION_OAUTH_REVOKED" }: the operator rebinds the
 * `notion-api` role in the Console. The extension holds nothing to rotate.
 */
export async function tokenHealthCheck(
  k9o: ExtensionClient = createExtensionClient(),
): Promise<TokenHealthResult> {
  try {
    await notionFetch(senderFor(k9o), "/users/me");
    return { healthy: true };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === NotionErrorCode.NOTION_OAUTH_REVOKED) {
      return {
        healthy: false,
        code: NotionErrorCode.NOTION_OAUTH_REVOKED,
        message: "The bound credential was refused. Rebind the notion-api role in the Console.",
      };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Backfill: public entry point
// ---------------------------------------------------------------------------

/**
 * notionBackfillTick: a full historical sweep without a time filter, writing the rows it finds. Respects the
 * `backfill_max_pages_per_workspace` ceiling and emits sync.backfill_* audit events. Idempotent: what is stored
 * already produces no new events.
 */
export async function notionBackfillTick(
  k9o: ExtensionClient = createExtensionClient(),
  opts: BackfillOptions & { sender?: AuthenticatedSender } = {},
): Promise<BackfillResult> {
  const sender = opts.sender ?? senderFor(k9o);
  const { workspaceId } = await ensureWorkspace(k9o.tables, sender);
  return backfillTick(k9o, sender, workspaceId, opts);
}
