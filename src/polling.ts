/**
 * k9o-notion — polling-based event synthesis.
 *
 * Notion does not provide native webhooks for public integrations at v2 launch.
 * This module implements a polling pattern:
 *
 *   1. POST /v1/search with { sort: { timestamp: "last_edited_time",
 *      direction: "descending" }, page_size: 100 } to fetch recently-modified
 *      pages and databases accessible to the integration.
 *   2. Compare each result's last_edited_time against the state-store cursor
 *      (per-entity Map<entityId, lastEditedTime> in module state).
 *   3. Emit synthetic PolledEvents for new or changed entities.
 *   4. Advance the cursor to the current poll timestamp on success.
 *
 * Dedupe is client-side: the state-store Map tracks the last_edited_time seen
 * per entity; entities whose last_edited_time matches the stored value are
 * skipped. On restart (empty state-store), all currently-visible entities
 * are treated as "created" and emitted once.
 *
 * Notion REST error envelope (non-2xx responses):
 *   { "object": "error", "status": <int>, "code": "<string>", "message": "<string>" }
 *
 * Application-error codes: "validation_error", "invalid_request_url",
 * "invalid_request", "invalid_json", "unauthorized", "restricted_resource",
 * "object_not_found", "conflict_error", "rate_limited", "internal_server_error",
 * "service_unavailable".
 */

import { notionError, NotionErrorCode } from "./errors.ts";
import { NOTION_PATH_PREFIX, NOTION_ROLE, NOTION_VERSION, type AuthenticatedSender } from "./transport.ts";

export { NOTION_VERSION };

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

export type PolledEventType =
  | "page.created"
  | "page.updated"
  | "database.created"
  | "database.updated"
  | "database_row.created"
  | "database_row.updated"
  | "comment.created";

export type PolledEvent = {
  /** Synthetic event type derived from entity type + diff result. */
  eventType: PolledEventType;
  /** Notion entity ID (page UUID or database UUID). */
  entityId: string;
  /** "page" | "database" */
  entityType: "page" | "database";
  /** "created" | "updated" — from diff result; "created" on first-seen. */
  action: "created" | "updated";
  /** True when the page is a row inside a Notion database. */
  isDatabaseRow: boolean;
  workspaceId: string;
  lastEditedTime: string;
  /** Raw Notion object from the search result. */
  data: Record<string, unknown>;
  polledAtMs: number;
};

// ---------------------------------------------------------------------------
// Notion REST error
// ---------------------------------------------------------------------------

export type NotionError = {
  code: string;
  message: string;
  status: number;
};

/**
 * parseNotionError — parse a Notion REST error envelope.
 *
 * Returns null if the response body does not match the error shape.
 */
export function parseNotionError(raw: unknown): NotionError | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r["object"] !== "error") return null;
  return {
    code: String(r["code"] ?? "unknown_error"),
    message: String(r["message"] ?? "Unknown Notion error"),
    status: Number(r["status"] ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Notion API fetch wrapper
// ---------------------------------------------------------------------------

/**
 * notionFetch — make an authenticated request to the Notion REST API through the platform's credential sender.
 *
 * The request carries the `Notion-Version` header and a JSON body for POST/PATCH; the platform adds the bound
 * credential and picks the host, so this function holds neither.
 *
 * Error mapping:
 *   429 → NOTION_API_RATE_LIMITED (caller handles adaptive backoff)
 *   401 → NOTION_OAUTH_REVOKED (the bound credential was refused; the operator rebinds the role)
 *   404 → NOTION_OBJECT_NOT_FOUND
 *   other non-2xx → generic Error with Notion error envelope detail
 */
export async function notionFetch(
  sender: AuthenticatedSender,
  path: string,
  opts: { method?: string; body?: unknown } = {},
): Promise<unknown> {
  const method = opts.method ?? "GET";
  // The platform adds the bound credential and chooses the host; the request names only a path.
  const response = await sender.send(NOTION_ROLE, {
    method,
    path: `${NOTION_PATH_PREFIX}${path}`,
    headers: {
      "Notion-Version": NOTION_VERSION,
      Accept: "application/json",
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const ok = response.status >= 200 && response.status < 300;
  const readJson = (): unknown => {
    try {
      return JSON.parse(response.body);
    } catch {
      return null;
    }
  };

  if (!ok) {
    if (response.status === 429) {
      throw notionError(NotionErrorCode.NOTION_API_RATE_LIMITED, `path=${path}`);
    }
    if (response.status === 401) {
      throw notionError(NotionErrorCode.NOTION_OAUTH_REVOKED, "the bound credential was refused; the operator rebinds the notion-api role");
    }
    if (response.status === 404) {
      throw notionError(NotionErrorCode.NOTION_OBJECT_NOT_FOUND, `path=${path}`);
    }
    const raw = readJson();
    const notionErr = parseNotionError(raw);
    if (notionErr) {
      throw new Error(`Notion API error [${notionErr.code}] (${notionErr.status}): ${notionErr.message}`);
    }
    throw new Error(`Notion API HTTP error (${response.status}): ${path}`);
  }

  return readJson();
}

// ---------------------------------------------------------------------------
// Search and diff
// ---------------------------------------------------------------------------

export type NotionSearchObject = Record<string, unknown>;

export type SearchResult = {
  results: NotionSearchObject[];
  hasMore: boolean;
  nextCursor: string | null;
};

/**
 * searchModified — fetch recently-modified pages and databases via POST /search.
 *
 * Sorts by `last_edited_time` descending so the most-recently-changed objects
 * appear first. When `since` is provided, only objects edited after that ISO
 * timestamp are relevant (Notion does not support server-side filtering by
 * timestamp in search; the caller filters client-side from the cursor).
 *
 * Returns up to `pageSize` results (default 100).
 */
export async function searchModified(
  sender: AuthenticatedSender,
  opts: { since?: string; pageSize?: number } = {},
): Promise<SearchResult> {
  const body: Record<string, unknown> = {
    sort: { direction: "descending", timestamp: "last_edited_time" },
    page_size: opts.pageSize ?? 100,
  };

  const raw = await notionFetch(sender, "/search", { method: "POST", body }) as Record<string, unknown>;

  const rawResults = (raw["results"] as NotionSearchObject[] | undefined) ?? [];

  // Client-side cursor filter: skip objects not edited after `since`.
  const results = opts.since
    ? rawResults.filter((obj) => {
        const t = String(obj["last_edited_time"] ?? "");
        return t > opts.since!;
      })
    : rawResults;

  return {
    results,
    hasMore: Boolean(raw["has_more"]),
    nextCursor: raw["next_cursor"] ? String(raw["next_cursor"]) : null,
  };
}

// ---------------------------------------------------------------------------
// Diff detection
// ---------------------------------------------------------------------------

/**
 * diffDetect — compare a Notion object's last_edited_time against the stored
 * cursor value to determine if it is new, changed, or unchanged.
 */
export function diffDetect(
  storedLastEditedTime: string | undefined,
  incomingLastEditedTime: string,
): "new" | "changed" | "unchanged" {
  if (!storedLastEditedTime) return "new";
  if (incomingLastEditedTime > storedLastEditedTime) return "changed";
  return "unchanged";
}

// ---------------------------------------------------------------------------
// Entity extractors
// ---------------------------------------------------------------------------

export type PageRow = {
  workspaceId: string;
  pageId: string;
  title: string;
  parentType: string;
  parentId: string;
  archived: boolean;
  url: string;
  lastEditedTime: string;
  createdTime: string;
  lastEventAtMs: number;
};

export function extractPageRow(workspaceId: string, obj: NotionSearchObject): PageRow {
  const parent = (obj["parent"] as Record<string, unknown> | undefined) ?? {};
  const parentType = String(parent["type"] ?? "");
  let parentId = "";
  if (parentType === "page_id") parentId = String(parent["page_id"] ?? "");
  else if (parentType === "database_id") parentId = String(parent["database_id"] ?? "");
  else if (parentType === "workspace") parentId = "workspace";

  const title = extractTitle(obj);

  return {
    workspaceId,
    pageId: String(obj["id"] ?? ""),
    title,
    parentType,
    parentId,
    archived: Boolean(obj["archived"]),
    url: String(obj["url"] ?? ""),
    lastEditedTime: String(obj["last_edited_time"] ?? ""),
    createdTime: String(obj["created_time"] ?? ""),
    lastEventAtMs: Date.now(),
  };
}

export type DatabaseRow = {
  workspaceId: string;
  databaseId: string;
  title: string;
  parentType: string;
  parentId: string;
  archived: boolean;
  url: string;
  lastEditedTime: string;
  createdTime: string;
  lastEventAtMs: number;
};

export function extractDatabaseRow(workspaceId: string, obj: NotionSearchObject): DatabaseRow {
  const parent = (obj["parent"] as Record<string, unknown> | undefined) ?? {};
  const parentType = String(parent["type"] ?? "");
  let parentId = "";
  if (parentType === "page_id") parentId = String(parent["page_id"] ?? "");
  else if (parentType === "workspace") parentId = "workspace";

  const title = extractTitle(obj);

  return {
    workspaceId,
    databaseId: String(obj["id"] ?? ""),
    title,
    parentType,
    parentId,
    archived: Boolean(obj["archived"]),
    url: String(obj["url"] ?? ""),
    lastEditedTime: String(obj["last_edited_time"] ?? ""),
    createdTime: String(obj["created_time"] ?? ""),
    lastEventAtMs: Date.now(),
  };
}

export type DatabaseRowEntry = {
  workspaceId: string;
  rowPageId: string;
  databaseId: string;
  title: string;
  archived: boolean;
  url: string;
  lastEditedTime: string;
  createdTime: string;
  lastEventAtMs: number;
};

export function extractDatabaseRowEntry(workspaceId: string, obj: NotionSearchObject): DatabaseRowEntry {
  const parent = (obj["parent"] as Record<string, unknown> | undefined) ?? {};
  const databaseId = String(parent["database_id"] ?? "");
  const title = extractTitle(obj);

  return {
    workspaceId,
    rowPageId: String(obj["id"] ?? ""),
    databaseId,
    title,
    archived: Boolean(obj["archived"]),
    url: String(obj["url"] ?? ""),
    lastEditedTime: String(obj["last_edited_time"] ?? ""),
    createdTime: String(obj["created_time"] ?? ""),
    lastEventAtMs: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Comment lifecycle (comment.created synthetic event)
// ---------------------------------------------------------------------------

export type NotionComment = {
  id: string;
  parent: Record<string, unknown>;
  discussion_id: string;
  created_time: string;
  rich_text: Array<{ plain_text?: string; [key: string]: unknown }>;
  [key: string]: unknown;
};

export type CommentRow = {
  workspaceId: string;
  commentId: string;
  pageId: string;
  discussionId: string;
  createdTime: string;
  polledAtMs: number;
};

/**
 * fetchPageComments — retrieve the first page of comments for a Notion page.
 *
 * Calls GET /v1/comments?block_id={pageId}. Returns up to 100 comments
 * (Notion's default page size). Callers emit comment.created for comment IDs
 * not yet in the seen-comments state-store.
 *
 * Note: Notion comment listing does not support `last_edited_time` filtering;
 * dedup is by comment ID in the seen-comments Map.
 */
export async function fetchPageComments(
  sender: AuthenticatedSender,
  pageId: string,
): Promise<NotionComment[]> {
  const raw = await notionFetch(
    sender,
    `/comments?block_id=${encodeURIComponent(pageId)}&page_size=100`,
  ) as Record<string, unknown>;
  return (raw["results"] as NotionComment[] | undefined) ?? [];
}

export function extractCommentRow(workspaceId: string, comment: NotionComment): CommentRow {
  const parent = (comment["parent"] as Record<string, unknown> | undefined) ?? {};
  const pageId = String(parent["page_id"] ?? parent["block_id"] ?? "");
  return {
    workspaceId,
    commentId: String(comment["id"] ?? ""),
    pageId,
    discussionId: String(comment["discussion_id"] ?? ""),
    createdTime: String(comment["created_time"] ?? ""),
    polledAtMs: Date.now(),
  };
}

/**
 * synthesiseEvent — build a PolledEvent from a Notion search result object.
 *
 * `diffResult` is "new" | "changed" from diffDetect; "new" maps to
 * "*.created", "changed" maps to "*.updated".
 */
export function synthesiseEvent(
  workspaceId: string,
  obj: NotionSearchObject,
  diffResult: "new" | "changed",
): PolledEvent {
  const entityId = String(obj["id"] ?? "");
  const lastEditedTime = String(obj["last_edited_time"] ?? "");
  const action = diffResult === "new" ? "created" : "updated";
  const objType = String(obj["object"] ?? "page");
  const entityType: "page" | "database" = objType === "database" ? "database" : "page";
  const parent = (obj["parent"] as Record<string, unknown> | undefined) ?? {};
  const isDatabaseRow = String(parent["type"] ?? "") === "database_id";

  let eventType: PolledEventType;
  if (entityType === "database") {
    eventType = action === "created" ? "database.created" : "database.updated";
  } else if (isDatabaseRow) {
    eventType = action === "created" ? "database_row.created" : "database_row.updated";
  } else {
    eventType = action === "created" ? "page.created" : "page.updated";
  }

  return {
    eventType,
    entityId,
    entityType,
    action,
    isDatabaseRow,
    workspaceId,
    lastEditedTime,
    data: obj,
    polledAtMs: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function extractTitle(obj: NotionSearchObject): string {
  // Notion pages: title is in properties.title (rich_text array) or title (for databases)
  const objType = String(obj["object"] ?? "");

  if (objType === "database") {
    const titleArr = obj["title"] as { plain_text?: string }[] | undefined;
    if (Array.isArray(titleArr) && titleArr.length > 0) {
      return titleArr.map((t) => t.plain_text ?? "").join("");
    }
    return "";
  }

  // Page: look in properties.title or properties.Name
  const props = obj["properties"] as Record<string, unknown> | undefined;
  if (!props) return "";

  for (const key of ["title", "Name", "Title"]) {
    const prop = props[key] as Record<string, unknown> | undefined;
    if (!prop) continue;
    const titleArr = prop["title"] as { plain_text?: string }[] | undefined;
    if (Array.isArray(titleArr) && titleArr.length > 0) {
      return titleArr.map((t) => t.plain_text ?? "").join("");
    }
  }
  return "";
}

// ---------------------------------------------------------------------------
// Adaptive backoff for rate-limited polling
// ---------------------------------------------------------------------------

/** Backoff state for a single workspace's polling loop. */
export type BackoffState = {
  /** Current backoff delay in milliseconds (0 = not backed off). */
  delayMs: number;
  /** Wall-clock timestamp (ms) when the backoff window expires. */
  resumeAtMs: number;
};

export const BACKOFF_INITIAL_MS = 5_000;
export const BACKOFF_MAX_MS = 60_000;

/**
 * advanceBackoff — compute the next backoff state after a 429.
 *
 * Doubles the current delay each call, capped at BACKOFF_MAX_MS.
 * Sets resumeAtMs = nowMs + newDelay.
 */
export function advanceBackoff(state: BackoffState, nowMs: number): BackoffState {
  const newDelay = state.delayMs === 0
    ? BACKOFF_INITIAL_MS
    : Math.min(state.delayMs * 2, BACKOFF_MAX_MS);
  return { delayMs: newDelay, resumeAtMs: nowMs + newDelay };
}

/**
 * clearBackoff — reset backoff after a successful poll cycle.
 */
export function clearBackoff(): BackoffState {
  return { delayMs: 0, resumeAtMs: 0 };
}

/**
 * isBackedOff — true if the workspace should skip polling at nowMs.
 */
export function isBackedOff(state: BackoffState, nowMs: number): boolean {
  return state.delayMs > 0 && nowMs < state.resumeAtMs;
}
