/**
 * k9o-notion — post-install historical backfill tick.
 *
 * Notion has no native webhooks; the first poll cycle only sees objects
 * modified since the cursor was initialised. The backfill tick runs a
 * full Search API sweep WITHOUT a `since` filter, paginating through all
 * objects accessible to the integration and emitting synthetic events for
 * anything not yet in the extension's tables (notion_pages / notion_databases / notion_database_rows).
 *
 * Trigger type: `sync-backfill-tick`
 * Config: `backfill_max_pages_per_workspace` (default 1000; -1 = no cap)
 *
 * Audit events emitted:
 *   - extension.notion.sync.backfill_started
 *   - extension.notion.sync.backfill_completed
 *   - extension.notion.sync.backfill_failed
 *
 * The backfill does NOT update the polling cursor: it writes the entity rows and
 * the event ledger, which is what "already seen" means to a tick. Normal tick()
 * cycles continue advancing the cursor independently.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import type { AuthenticatedSender } from "./transport.ts";
import { loadKnown, persistEvents } from "./store.ts";
import {
  notionFetch,
  synthesiseEvent,
  diffDetect,
  type NotionSearchObject,
  type PolledEvent,
} from "./polling.ts";
import { NotionErrorCode } from "./errors.ts";
import {
  buildSyncBackfillStarted,
  buildSyncBackfillCompleted,
  buildSyncBackfillFailed,
} from "./audit.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BackfillOptions = {
  /**
   * Maximum number of pages to process in this backfill run.
   * Corresponds to the `backfill_max_pages_per_workspace` config flag.
   * -1 means no cap (process all accessible objects).
   * Default: 1000.
   */
  maxPages?: number;
  /** Page size per Search API call. Default 100. */
  pageSize?: number;
  /** Override current time for deterministic tests. */
  nowMs?: number;
};

export type BackfillResult = {
  pagesProcessed: number;
  eventsEmitted: number;
  durationMs: number;
  /** True if the backfill was capped by maxPages before exhausting results. */
  capped: boolean;
};

// ---------------------------------------------------------------------------
// Core backfill pagination helper (exported for tests)
// ---------------------------------------------------------------------------

/**
 * searchAllPages — paginate through Notion Search API results without a
 * `since` filter, yielding up to `limit` objects.
 *
 * Paginates using Notion's `next_cursor` until `has_more === false` or the
 * `limit` is reached. Returns all fetched objects.
 */
export async function searchAllPages(
  sender: AuthenticatedSender,
  opts: { pageSize?: number; limit?: number } = {},
): Promise<{ results: NotionSearchObject[]; capped: boolean }> {
  const pageSize = opts.pageSize ?? 100;
  const limit = opts.limit ?? -1;
  const results: NotionSearchObject[] = [];
  let cursor: string | null = null;
  let capped = false;

  while (true) {
    const body: Record<string, unknown> = {
      sort: { direction: "descending", timestamp: "last_edited_time" },
      page_size: pageSize,
      ...(cursor ? { start_cursor: cursor } : {}),
    };

    const raw = await notionFetch(sender, "/search", {
      method: "POST",
      body,
    }) as Record<string, unknown>;

    const page = (raw["results"] as NotionSearchObject[] | undefined) ?? [];
    results.push(...page);

    if (limit > 0 && results.length >= limit) {
      results.splice(limit); // trim to exact limit
      capped = true;
      break;
    }

    if (!raw["has_more"]) break;
    cursor = raw["next_cursor"] ? String(raw["next_cursor"]) : null;
    if (!cursor) break;
  }

  return { results, capped };
}

// ---------------------------------------------------------------------------
// backfillTick
// ---------------------------------------------------------------------------

/**
 * backfillTick — execute a full historical backfill sweep.
 *
 * Stateless: what is already seen is read from the extension's tables, and the
 * events found are written back to them before the function returns, so a
 * repeated sweep emits nothing new.
 *
 * @param k9o           Extension client (audit + tables)
 * @param sender        The platform-sent Notion transport (no token in this process)
 * @param workspaceId   Notion workspace id (for event attribution)
 * @param opts          Backfill options (maxPages, pageSize, nowMs)
 */
export async function backfillTick(
  k9o: ExtensionClient,
  sender: AuthenticatedSender,
  workspaceId: string,
  opts: BackfillOptions = {},
): Promise<BackfillResult> {
  const maxPages = opts.maxPages ?? 1000;
  const pageSize = opts.pageSize ?? 100;
  const startMs = Date.now();

  // Audit: backfill_started
  await buildSyncBackfillStarted(k9o.audit.emit.bind(k9o.audit), {
    workspaceId,
    maxPages,
  }).catch(() => { /* non-fatal */ });

  let pagesProcessed = 0;
  let eventsEmitted = 0;

  try {
    const searchOpts: { pageSize: number; limit?: number } = { pageSize };
    if (maxPages > 0) searchOpts.limit = maxPages;
    const { results, capped } = await searchAllPages(sender, searchOpts);

    const events: PolledEvent[] = [];
    const known = await loadKnown(
      k9o.tables,
      workspaceId,
      results.map((o) => String(o["id"] ?? "")).filter((id) => id !== ""),
    );

    for (const obj of results) {
      const entityId = String(obj["id"] ?? "");
      const lastEditedTime = String(obj["last_edited_time"] ?? "");
      if (!entityId || !lastEditedTime) continue;

      pagesProcessed++;

      const diff = diffDetect(known.get(entityId), lastEditedTime);
      if (diff === "unchanged") continue;

      events.push(synthesiseEvent(workspaceId, obj, diff));
      eventsEmitted++;
    }
    await persistEvents(k9o.tables, events);

    const durationMs = Date.now() - startMs;

    // Audit: backfill_completed
    await buildSyncBackfillCompleted(k9o.audit.emit.bind(k9o.audit), {
      workspaceId,
      pagesProcessed,
      durationMs,
    }).catch(() => { /* non-fatal */ });

    return { pagesProcessed, eventsEmitted, durationMs, capped };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const code = (err as { code?: string }).code ?? "UNKNOWN";

    // Audit: backfill_failed
    await buildSyncBackfillFailed(k9o.audit.emit.bind(k9o.audit), {
      workspaceId,
      errorCode: code,
      pagesProcessed,
      durationMs,
    }).catch(() => { /* non-fatal */ });

    throw err;
  }
}
