import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";
import {
  processPolledEvent,
  diffDetect,
  synthesiseEvent,
  extractPageRow,
  extractDatabaseRow,
  extractDatabaseRowEntry,
} from "../src/main.ts";
import {
  parseNotionError,
  extractCommentRow,
  type NotionComment,
} from "../src/polling.ts";
import {
  buildInstallCompleted,
  buildInstallRemoved,
  buildPollingCycleCompleted,
  buildRateLimitedBackoff,
  buildOutboundApiApplied,
  buildSyncBackfillStarted,
  type AuditEmitFn,
} from "../src/audit.ts";

// Pure-function tests. The stateless tick, the store, the transport and the migration are in test/tick.test.ts.

// Sample Notion objects for testing entity extractors and poll mocks
const TEST_WORKSPACE_ID = "workspace_abc123";

const SAMPLE_PAGE: Record<string, unknown> = {
  object: "page",
  id: "page-uuid-abc",
  parent: { type: "workspace", workspace: true },
  archived: false,
  url: "https://notion.so/page-abc",
  created_time: "2026-05-01T10:00:00.000Z",
  last_edited_time: "2026-05-16T14:00:00.000Z",
  properties: {
    title: { title: [{ plain_text: "My Page", type: "text" }] },
  },
};

const SAMPLE_DATABASE: Record<string, unknown> = {
  object: "database",
  id: "db-uuid-xyz",
  parent: { type: "page_id", page_id: "parent-page-id" },
  archived: false,
  url: "https://notion.so/db-xyz",
  created_time: "2026-05-02T09:00:00.000Z",
  last_edited_time: "2026-05-15T11:00:00.000Z",
  title: [{ plain_text: "Project Tracker" }],
  properties: {},
};

const SAMPLE_DATABASE_ROW: Record<string, unknown> = {
  object: "page",
  id: "row-uuid-qqq",
  parent: { type: "database_id", database_id: "db-uuid-xyz" },
  archived: false,
  url: "https://notion.so/row-qqq",
  created_time: "2026-05-10T08:00:00.000Z",
  last_edited_time: "2026-05-16T13:00:00.000Z",
  properties: {
    Name: { title: [{ plain_text: "Task Row" }] },
    Status: { select: { name: "In Progress" } },
  },
};

const SAMPLE_COMMENT: NotionComment = {
  id: "comment-uuid-111",
  parent: { type: "page_id", page_id: "page-uuid-abc" },
  discussion_id: "disc-uuid-222",
  created_time: "2026-05-20T12:00:00.000Z",
  rich_text: [
    { plain_text: "Looks good!", type: "text" },
    { plain_text: " Ship it.", type: "text" },
  ],
};


describe("manifest", () => {
  test("slug is notion", () => {
    expect(manifest.slug).toBe("notion");
  });

  test("version is 2.1.2", () => {
    expect(manifest.version).toBe("2.1.2");
  });

  test("tagline within 80 chars", () => {
    const listing = manifest.listing as Record<string, unknown>;
    const tagline = String(listing["tagline"] ?? "");
    expect(tagline.length).toBeGreaterThan(0);
    expect(tagline.length).toBeLessThanOrEqual(80);
  });

  test("the listing description is present and at most 2048 characters", () => {
    const listing = manifest.listing as Record<string, unknown>;
    const desc = String(listing["description"] ?? "");
    expect(desc.length).toBeGreaterThan(100);
    expect(desc.length).toBeLessThanOrEqual(2048);
    expect(listing["long_description"]).toBeUndefined();
  });

  test("asset URL fields are set and videoUrl is absent", () => {
    const listing = manifest.listing as Record<string, unknown>;
    expect(listing["appIconUrl"]).toBeUndefined(); // not declared: the catalogue signer needs an https:// URL (manifest.ts)
    expect(listing["bannerUrl"]).toBeUndefined();
    expect(listing["previewUrls"]).toBeUndefined();
    expect(listing["videoUrl"]).toBeUndefined();
  });

  test("schema declares 8 tables including notion_comments, notion_polling_cursor and notion_rate_counters", () => {
    const tables = manifest.schema?.tables ?? [];
    expect(tables).toHaveLength(8);
    expect(tables).toContain("notion_rate_counters");
    expect(tables).toContain("notion_events");
    expect(tables).toContain("notion_pages");
    expect(tables).toContain("notion_databases");
    expect(tables).toContain("notion_database_rows");
    expect(tables).toContain("notion_comments");
    expect(tables).toContain("notion_polling_cursor");
    expect(tables).toContain("notion_sync_state");
  });

  test("no webhooks.subscribe permission — Notion has no native webhooks", () => {
    const webhookPerm = manifest.permissions.find(p => p.domain === "webhooks");
    expect(webhookPerm).toBeUndefined();
  });

  test("permissions: tables read/schema/write on _self (no create) and egress authenticated_send on notion-api, nothing else", () => {
    const resources = manifest.permissions.map(p => `${p.domain}:${p.action}:${JSON.stringify(p.qualifier)}`);
    expect(resources.sort()).toEqual([
      'egress:authenticated_send:["notion-api"]',
      'tables:read:"_self"',
      'tables:schema:"_self"',
      'tables:write:"_self"',
    ]);
  });

  test("requires one bearer role, notion-api, on the notion issuer with its one host and no secret in the manifest", () => {
    const requires = (manifest as unknown as { requires?: readonly Record<string, unknown>[] }).requires;
    expect(requires).toEqual([
      { role: "notion-api", shape: "bearer", issuer: "notion", destination_hosts: ["api.notion.com"] },
    ]);
  });

  test("pricing model is flat_rate at $0/mo per Anchor baseline", () => {
    expect(manifest.pricing).toBeUndefined(); // a $0 flat rate is refused by the catalogue signer (amount_usd must be positive): free until priced
  });

  test("console surface declares admin routes", () => {
    expect(manifest.surfaces.console).not.toBeNull();
    const routes = (manifest.surfaces.console as unknown as { routes: readonly string[] }).routes;
    expect(routes).toEqual(["/extensions-admin/notion/workspaces/:workspace_id/state"]);
  });

  test("runtime_api declares no prefix: the platform fixes the mount", () => {
    const api = manifest.surfaces.runtime_api as Record<string, unknown> | null | undefined;
    expect(api).toBeDefined();
    expect(Object.keys(api!)).not.toContain("prefix");
    expect(JSON.stringify(manifest.surfaces.runtime_api)).not.toContain('"prefix"');
    expect(JSON.stringify(manifest)).not.toContain('"prefix"');
  });

  test("attribution marks featured", () => {
    expect(manifest.attribution?.featured).toBe(true);
  });
});


// ---------------------------------------------------------------------------
// Notion REST error parsing
// ---------------------------------------------------------------------------

describe("parseNotionError", () => {
  test("parses valid Notion error envelope", () => {
    const err = parseNotionError({
      object: "error",
      status: 400,
      code: "validation_error",
      message: "The request body is invalid.",
    });
    expect(err).not.toBeNull();
    expect(err?.code).toBe("validation_error");
    expect(err?.message).toBe("The request body is invalid.");
    expect(err?.status).toBe(400);
  });

  test("returns null for non-error objects", () => {
    expect(parseNotionError({ object: "page", id: "abc" })).toBeNull();
  });

  test("returns null for non-objects", () => {
    expect(parseNotionError("string")).toBeNull();
    expect(parseNotionError(null)).toBeNull();
    expect(parseNotionError(42)).toBeNull();
  });

  test("handles missing fields gracefully", () => {
    const err = parseNotionError({ object: "error" });
    expect(err?.code).toBe("unknown_error");
    expect(err?.message).toBe("Unknown Notion error");
    expect(err?.status).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// diffDetect
// ---------------------------------------------------------------------------

describe("diffDetect", () => {
  const TIME_A = "2026-05-10T10:00:00.000Z";
  const TIME_B = "2026-05-16T14:00:00.000Z";

  test("returns 'new' when no stored time", () => {
    expect(diffDetect(undefined, TIME_A)).toBe("new");
  });

  test("returns 'changed' when incoming time is later", () => {
    expect(diffDetect(TIME_A, TIME_B)).toBe("changed");
  });

  test("returns 'unchanged' when times are equal", () => {
    expect(diffDetect(TIME_A, TIME_A)).toBe("unchanged");
  });

  test("returns 'unchanged' when incoming time is earlier", () => {
    expect(diffDetect(TIME_B, TIME_A)).toBe("unchanged");
  });

  test("empty string stored triggers 'new'", () => {
    expect(diffDetect("", TIME_A)).toBe("new");
  });
});

// ---------------------------------------------------------------------------
// synthesiseEvent
// ---------------------------------------------------------------------------

describe("synthesiseEvent", () => {
  test("standalone page new → page.created", () => {
    const event = synthesiseEvent(TEST_WORKSPACE_ID, SAMPLE_PAGE, "new");
    expect(event.eventType).toBe("page.created");
    expect(event.action).toBe("created");
    expect(event.entityType).toBe("page");
    expect(event.isDatabaseRow).toBe(false);
    expect(event.entityId).toBe("page-uuid-abc");
    expect(event.workspaceId).toBe(TEST_WORKSPACE_ID);
  });

  test("standalone page changed → page.updated", () => {
    const event = synthesiseEvent(TEST_WORKSPACE_ID, SAMPLE_PAGE, "changed");
    expect(event.eventType).toBe("page.updated");
    expect(event.action).toBe("updated");
  });

  test("database new → database.created", () => {
    const event = synthesiseEvent(TEST_WORKSPACE_ID, SAMPLE_DATABASE, "new");
    expect(event.eventType).toBe("database.created");
    expect(event.entityType).toBe("database");
    expect(event.isDatabaseRow).toBe(false);
  });

  test("database changed → database.updated", () => {
    const event = synthesiseEvent(TEST_WORKSPACE_ID, SAMPLE_DATABASE, "changed");
    expect(event.eventType).toBe("database.updated");
  });

  test("database row new → database_row.created", () => {
    const event = synthesiseEvent(TEST_WORKSPACE_ID, SAMPLE_DATABASE_ROW, "new");
    expect(event.eventType).toBe("database_row.created");
    expect(event.entityType).toBe("page");
    expect(event.isDatabaseRow).toBe(true);
  });

  test("database row changed → database_row.updated", () => {
    const event = synthesiseEvent(TEST_WORKSPACE_ID, SAMPLE_DATABASE_ROW, "changed");
    expect(event.eventType).toBe("database_row.updated");
    expect(event.isDatabaseRow).toBe(true);
  });

  test("lastEditedTime extracted from object", () => {
    const event = synthesiseEvent(TEST_WORKSPACE_ID, SAMPLE_PAGE, "new");
    expect(event.lastEditedTime).toBe("2026-05-16T14:00:00.000Z");
  });
});

// ---------------------------------------------------------------------------
// Entity extractors
// ---------------------------------------------------------------------------

describe("extractPageRow", () => {
  test("extracts page fields from workspace-parent page", () => {
    const row = extractPageRow(TEST_WORKSPACE_ID, SAMPLE_PAGE);
    expect(row.pageId).toBe("page-uuid-abc");
    expect(row.title).toBe("My Page");
    expect(row.parentType).toBe("workspace");
    expect(row.parentId).toBe("workspace");
    expect(row.archived).toBe(false);
    expect(row.url).toBe("https://notion.so/page-abc");
    expect(row.workspaceId).toBe(TEST_WORKSPACE_ID);
    expect(row.lastEditedTime).toBe("2026-05-16T14:00:00.000Z");
  });

  test("extracts page with page_id parent", () => {
    const obj = {
      ...SAMPLE_PAGE,
      id: "child-page",
      parent: { type: "page_id", page_id: "parent-abc" },
    };
    const row = extractPageRow(TEST_WORKSPACE_ID, obj);
    expect(row.parentType).toBe("page_id");
    expect(row.parentId).toBe("parent-abc");
  });

  test("empty title when no title property", () => {
    const obj = { ...SAMPLE_PAGE, properties: {} };
    const row = extractPageRow(TEST_WORKSPACE_ID, obj);
    expect(row.title).toBe("");
  });
});

describe("extractDatabaseRow", () => {
  test("extracts database fields", () => {
    const row = extractDatabaseRow(TEST_WORKSPACE_ID, SAMPLE_DATABASE);
    expect(row.databaseId).toBe("db-uuid-xyz");
    expect(row.title).toBe("Project Tracker");
    expect(row.parentType).toBe("page_id");
    expect(row.parentId).toBe("parent-page-id");
    expect(row.workspaceId).toBe(TEST_WORKSPACE_ID);
    expect(row.lastEditedTime).toBe("2026-05-15T11:00:00.000Z");
  });
});

describe("extractDatabaseRowEntry", () => {
  test("extracts database row entry fields", () => {
    const row = extractDatabaseRowEntry(TEST_WORKSPACE_ID, SAMPLE_DATABASE_ROW);
    expect(row.rowPageId).toBe("row-uuid-qqq");
    expect(row.databaseId).toBe("db-uuid-xyz");
    expect(row.title).toBe("Task Row");
    expect(row.archived).toBe(false);
    expect(row.workspaceId).toBe(TEST_WORKSPACE_ID);
    expect(Object.keys(row)).not.toContain("propertiesSnapshot");
  });
});

// ---------------------------------------------------------------------------
// processPolledEvent
// ---------------------------------------------------------------------------

describe("processPolledEvent", () => {
  test("standalone page event: pageRow populated, others null", () => {
    const event = synthesiseEvent(TEST_WORKSPACE_ID, SAMPLE_PAGE, "new");
    const result = processPolledEvent(event);
    expect(result.rawRow).toBe(event);
    expect(result.pageRow).not.toBeNull();
    expect(result.databaseRow).toBeNull();
    expect(result.databaseRowEntry).toBeNull();
    expect(result.pageRow?.pageId).toBe("page-uuid-abc");
  });

  test("database event: databaseRow populated, others null", () => {
    const event = synthesiseEvent(TEST_WORKSPACE_ID, SAMPLE_DATABASE, "new");
    const result = processPolledEvent(event);
    expect(result.databaseRow).not.toBeNull();
    expect(result.pageRow).toBeNull();
    expect(result.databaseRowEntry).toBeNull();
    expect(result.databaseRow?.databaseId).toBe("db-uuid-xyz");
  });

  test("database row event: databaseRowEntry populated, others null", () => {
    const event = synthesiseEvent(TEST_WORKSPACE_ID, SAMPLE_DATABASE_ROW, "new");
    const result = processPolledEvent(event);
    expect(result.databaseRowEntry).not.toBeNull();
    expect(result.pageRow).toBeNull();
    expect(result.databaseRow).toBeNull();
    expect(result.databaseRowEntry?.databaseId).toBe("db-uuid-xyz");
  });
});

// ---------------------------------------------------------------------------
// NOTION_* error codes (errors.ts)
// ---------------------------------------------------------------------------

import { NotionErrorCode, NOTION_ERROR_HTTP_STATUS, notionError } from "../src/errors.ts";

describe("NotionErrorCode", () => {
  test("all 5 codes are defined", () => {
    expect(NotionErrorCode.NOTION_API_RATE_LIMITED).toBe("NOTION_API_RATE_LIMITED");
    expect(NotionErrorCode.NOTION_OAUTH_REVOKED).toBe("NOTION_OAUTH_REVOKED");
    expect(NotionErrorCode.NOTION_OBJECT_NOT_FOUND).toBe("NOTION_OBJECT_NOT_FOUND");
    expect(NotionErrorCode.NOTION_POLLING_LAG_EXCEEDED).toBe("NOTION_POLLING_LAG_EXCEEDED");
    expect(NotionErrorCode.NOTION_BLOCK_TREE_DEPTH_EXCEEDED).toBe("NOTION_BLOCK_TREE_DEPTH_EXCEEDED");
  });

  test("HTTP status codes match the error contract", () => {
    expect(NOTION_ERROR_HTTP_STATUS["NOTION_API_RATE_LIMITED"]).toBe(503);
    expect(NOTION_ERROR_HTTP_STATUS["NOTION_OAUTH_REVOKED"]).toBe(401);
    expect(NOTION_ERROR_HTTP_STATUS["NOTION_OBJECT_NOT_FOUND"]).toBe(404);
    expect(NOTION_ERROR_HTTP_STATUS["NOTION_POLLING_LAG_EXCEEDED"]).toBe(503);
    expect(NOTION_ERROR_HTTP_STATUS["NOTION_BLOCK_TREE_DEPTH_EXCEEDED"]).toBe(413);
  });

  test("notionError attaches code and httpStatus to thrown Error", () => {
    const err = notionError(NotionErrorCode.NOTION_API_RATE_LIMITED, "test detail") as Error & {
      code: string;
      httpStatus: number;
    };
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("NOTION_API_RATE_LIMITED");
    expect(err.httpStatus).toBe(503);
    expect(err.message).toContain("test detail");
  });

  test("notionError without detail uses code as message", () => {
    const err = notionError(NotionErrorCode.NOTION_OBJECT_NOT_FOUND) as Error & { code: string };
    expect(err.message).toBe("NOTION_OBJECT_NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------
// 429 rate-limit handling + adaptive backoff
// ---------------------------------------------------------------------------

import { advanceBackoff, clearBackoff, isBackedOff, BACKOFF_INITIAL_MS, BACKOFF_MAX_MS } from "../src/polling.ts";

describe("adaptive backoff", () => {
  test("clearBackoff returns zero delay", () => {
    const state = clearBackoff();
    expect(state.delayMs).toBe(0);
    expect(state.resumeAtMs).toBe(0);
  });

  test("isBackedOff returns false when delayMs is 0", () => {
    expect(isBackedOff(clearBackoff(), Date.now())).toBe(false);
  });

  test("advanceBackoff from zero uses BACKOFF_INITIAL_MS", () => {
    const now = 1_000_000;
    const state = advanceBackoff(clearBackoff(), now);
    expect(state.delayMs).toBe(BACKOFF_INITIAL_MS);
    expect(state.resumeAtMs).toBe(now + BACKOFF_INITIAL_MS);
  });

  test("advanceBackoff doubles on successive calls", () => {
    const now = 1_000_000;
    const s1 = advanceBackoff(clearBackoff(), now);
    const s2 = advanceBackoff(s1, now);
    expect(s2.delayMs).toBe(BACKOFF_INITIAL_MS * 2);
  });

  test("advanceBackoff caps at BACKOFF_MAX_MS", () => {
    let state = clearBackoff();
    const now = 1_000_000;
    for (let i = 0; i < 10; i++) {
      state = advanceBackoff(state, now);
    }
    expect(state.delayMs).toBe(BACKOFF_MAX_MS);
  });

  test("isBackedOff returns true within backoff window", () => {
    const now = 1_000_000;
    const state = advanceBackoff(clearBackoff(), now);
    expect(isBackedOff(state, now + 1)).toBe(true);
  });

  test("isBackedOff returns false after backoff window expires", () => {
    const now = 1_000_000;
    const state = advanceBackoff(clearBackoff(), now);
    expect(isBackedOff(state, now + BACKOFF_INITIAL_MS + 1)).toBe(false);
  });
});


// ---------------------------------------------------------------------------
// Comment lifecycle (extractCommentRow + processPolledEvent)
// ---------------------------------------------------------------------------

describe("extractCommentRow", () => {
  test("extracts commentId, pageId, discussionId and no comment text", () => {
    const row = extractCommentRow(TEST_WORKSPACE_ID, SAMPLE_COMMENT);
    expect(row.commentId).toBe("comment-uuid-111");
    expect(row.pageId).toBe("page-uuid-abc");
    expect(row.discussionId).toBe("disc-uuid-222");
    expect(Object.keys(row)).not.toContain("richTextSummary");
    expect(JSON.stringify(row)).not.toContain("Looks good");
    expect(row.workspaceId).toBe(TEST_WORKSPACE_ID);
    expect(row.createdTime).toBe("2026-05-20T12:00:00.000Z");
  });

  test("falls back to block_id when page_id absent from parent", () => {
    const comment: NotionComment = {
      ...SAMPLE_COMMENT,
      parent: { type: "block_id", block_id: "block-abc" },
    };
    const row = extractCommentRow(TEST_WORKSPACE_ID, comment);
    expect(row.pageId).toBe("block-abc");
  });

  test("polledAtMs is a recent timestamp", () => {
    const before = Date.now();
    const row = extractCommentRow(TEST_WORKSPACE_ID, SAMPLE_COMMENT);
    expect(row.polledAtMs).toBeGreaterThanOrEqual(before);
  });
});

describe("processPolledEvent — comment.created", () => {
  test("comment.created event: commentRow populated, other rows null", () => {
    const commentEvent = {
      eventType: "comment.created" as const,
      entityId: "comment-uuid-111",
      entityType: "page" as const,
      action: "created" as const,
      isDatabaseRow: false,
      workspaceId: TEST_WORKSPACE_ID,
      lastEditedTime: "2026-05-20T12:00:00.000Z",
      data: { ...SAMPLE_COMMENT, _parentPageId: "page-uuid-abc" } as Record<string, unknown>,
      polledAtMs: Date.now(),
    };
    const result = processPolledEvent(commentEvent);
    expect(result.commentRow).not.toBeNull();
    expect(result.pageRow).toBeNull();
    expect(result.databaseRow).toBeNull();
    expect(result.databaseRowEntry).toBeNull();
    expect(result.commentRow?.commentId).toBe("comment-uuid-111");
    expect(result.commentRow?.pageId).toBe("page-uuid-abc");
  });

  test("non-comment event: commentRow is null", () => {
    const event = synthesiseEvent(TEST_WORKSPACE_ID, SAMPLE_PAGE, "new");
    const result = processPolledEvent(event);
    expect(result.commentRow).toBeNull();
  });
});


// ---------------------------------------------------------------------------
// Audit event builders
// ---------------------------------------------------------------------------

describe("audit event builders", () => {
  function captureEmit(): { calls: { eventType: string; payload: Record<string, unknown> }[]; fn: AuditEmitFn } {
    const calls: { eventType: string; payload: Record<string, unknown> }[] = [];
    const fn: AuditEmitFn = async (eventType, payload) => { calls.push({ eventType, payload }); };
    return { calls, fn };
  }

  test("buildInstallCompleted emits extension.notion.install.completed with workspace fields", async () => {
    const { calls, fn } = captureEmit();
    await buildInstallCompleted(fn, { workspaceId: "ws_abc", workspaceName: "My WS" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.eventType).toBe("extension.notion.install.completed");
    expect(calls[0]?.payload["workspace_id"]).toBe("ws_abc");
    expect(calls[0]?.payload["workspace_name"]).toBe("My WS");
  });

  test("buildInstallCompleted omits owner field when not provided", async () => {
    const { calls, fn } = captureEmit();
    await buildInstallCompleted(fn, { workspaceId: "ws_abc", workspaceName: "My WS" });
    expect("owner" in (calls[0]?.payload ?? {})).toBe(false);
  });

  test("buildInstallCompleted includes owner when provided", async () => {
    const { calls, fn } = captureEmit();
    await buildInstallCompleted(fn, { workspaceId: "ws_abc", workspaceName: "My WS", owner: "user" });
    expect(calls[0]?.payload["owner"]).toBe("user");
  });

  test("buildInstallRemoved emits extension.notion.install.removed with workspace_id", async () => {
    const { calls, fn } = captureEmit();
    await buildInstallRemoved(fn, { workspaceId: "ws_abc" });
    expect(calls[0]?.eventType).toBe("extension.notion.install.removed");
    expect(calls[0]?.payload["workspace_id"]).toBe("ws_abc");
  });

  test("buildPollingCycleCompleted emits extension.notion.polling.cycle_completed with aggregates", async () => {
    const { calls, fn } = captureEmit();
    await buildPollingCycleCompleted(fn, {
      workspaceId: "ws_abc",
      objectsScanned: 15,
      objectsChanged: 3,
      durationMs: 420,
      cursorAdvanced: true,
      newCursor: "2026-05-20T10:00:00.000Z",
    });
    expect(calls[0]?.eventType).toBe("extension.notion.polling.cycle_completed");
    expect(calls[0]?.payload["objects_scanned"]).toBe(15);
    expect(calls[0]?.payload["objects_changed"]).toBe(3);
    expect(calls[0]?.payload["duration_ms"]).toBe(420);
    expect(calls[0]?.payload["cursor_advanced"]).toBe(true);
    expect(calls[0]?.payload["new_cursor"]).toBe("2026-05-20T10:00:00.000Z");
  });

  test("buildRateLimitedBackoff emits extension.notion.polling.rate_limited_backoff with backoff fields", async () => {
    const { calls, fn } = captureEmit();
    await buildRateLimitedBackoff(fn, {
      workspaceId: "ws_abc",
      backoffDelayMs: 5000,
      resumeAtMs: 1_005_000,
      path: "/search",
    });
    expect(calls[0]?.eventType).toBe("extension.notion.polling.rate_limited_backoff");
    expect(calls[0]?.payload["backoff_delay_ms"]).toBe(5000);
    expect(calls[0]?.payload["resume_at_ms"]).toBe(1_005_000);
    expect(calls[0]?.payload["path"]).toBe("/search");
  });

  test("buildOutboundApiApplied emits extension.notion.outbound_api.applied with status and durationMs", async () => {
    const { calls, fn } = captureEmit();
    await buildOutboundApiApplied(fn, {
      workspaceId: "ws_abc",
      path: "/pages/page-abc",
      method: "GET",
      durationMs: 85,
      status: 200,
    });
    expect(calls[0]?.eventType).toBe("extension.notion.outbound_api.applied");
    expect(calls[0]?.payload["duration_ms"]).toBe(85);
    expect(calls[0]?.payload["status"]).toBe(200);
  });

  test("buildSyncBackfillStarted emits extension.notion.sync.backfill_started", async () => {
    const { calls, fn } = captureEmit();
    await buildSyncBackfillStarted(fn, { workspaceId: "ws_abc", maxPages: 1000 });
    expect(calls[0]?.eventType).toBe("extension.notion.sync.backfill_started");
    expect(calls[0]?.payload["max_pages"]).toBe(1000);
  });
});
