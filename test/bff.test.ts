import { describe, expect, test } from "bun:test";
import { createExtensionClient } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { SYNC_STATUS_PATH, makeBffHandlers, registerBff, type BffTables } from "../src/bff.ts";

const CTX = { client: { pluginToken: "tok_secret_value", baseUrl: "http://x", projectId: "p", projectSlug: "p" } } as never;

function stub(data: Record<string, Array<Record<string, unknown>>>) {
  const tables: BffTables = {
    async query(name, filter, opts) {
      let rows = (data[name] ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      if (opts?.select) rows = rows.map((r) => Object.fromEntries(opts.select!.map((k) => [k, r[k]])));
      return { rows, cursor: null };
    },
  };
  return tables;
}

const seed = () => ({
  notion_sync_state: [
    {
      workspace_id: "ws_1", workspace_name: "Acme", installed_at: "2026-11-01T09:00:00Z",
      access_token_ct: "CANARY_TOKEN_CT", access_token_key_id: "CANARY_KEY_ID", bot_id: "CANARY_BOT", workspace_icon: "CANARY_ICON",
    },
    { workspace_id: "ws_2", workspace_name: "Other", access_token_ct: "CANARY_OTHER" },
  ],
  notion_polling_cursor: [{ workspace_id: "ws_1", last_edited_cursor: "2026-11-05T08:00:00Z", last_polled_at: "2026-11-05T08:01:00Z" }],
  notion_pages: [
    { workspace_id: "ws_1", page_id: "p1", title: "CANARY_TITLE", url: "https://CANARY_URL" },
    { workspace_id: "ws_1", page_id: "p2", title: "x" },
    { workspace_id: "ws_2", page_id: "p9" },
  ],
  notion_databases: [{ workspace_id: "ws_1", database_id: "d1" }],
  notion_database_rows: [
    { workspace_id: "ws_1", row_page_id: "r1", properties_snapshot: { secret: "CANARY_PROPS" } },
    { workspace_id: "ws_1", row_page_id: "r2" },
    { workspace_id: "ws_1", row_page_id: "r3" },
  ],
  notion_comments: [{ workspace_id: "ws_1", comment_id: "c1", rich_text_summary: "CANARY_COMMENT" }],
  notion_events: [
    { workspace_id: "ws_1", event_key: "a", event_type: "page.updated", polled_at: "2026-11-05T07:00:00Z" },
    { workspace_id: "ws_1", event_key: "b", event_type: "page.updated", polled_at: "2026-11-04T07:00:00Z" },
    { workspace_id: "ws_1", event_key: "c", event_type: "page.created", polled_at: "2026-11-03T07:00:00Z" },
    { workspace_id: "ws_2", event_key: "z", event_type: "page.created", polled_at: "2026-11-05T09:00:00Z" },
  ],
});

function setup(data: Record<string, Array<Record<string, unknown>>> = seed()) {
  const h = makeBffHandlers({ tablesFor: () => stub(data) });
  const req = (over: Record<string, unknown>) =>
    ({ path: SYNC_STATUS_PATH, params: {}, method: "GET", query: {}, headers: {}, body: null, ...over }) as never;
  return { h, req };
}

describe("sync status", () => {
  test("found: page shape, counts scoped to the workspace", async () => {
    const { h, req } = setup();
    const r = await h.status(req({ query: { workspaceId: "ws_1" } }), CTX);
    expect(r.status).toBe(200);
    const b = r.body as Record<string, unknown>;
    expect(b["recorded"]).toBe(true);
    expect(b["workspace_name"]).toBe("Acme");
    expect(b["page_count"]).toBe(2);
    expect(b["database_count"]).toBe(1);
    expect(b["database_row_count"]).toBe(3);
    expect(b["comment_count"]).toBe(1);
    expect(b["installed_at"]).toBe(Math.floor(Date.parse("2026-11-01T09:00:00Z") / 1000));
    expect(b["last_polled_at"]).toBe(Math.floor(Date.parse("2026-11-05T08:01:00Z") / 1000));
    expect(b["polling_cursor"]).toBe("2026-11-05T08:00:00Z");
    expect(b["per_event_type"]).toEqual([
      { event_type: "page.updated", events_consumed: 2, last_event_at: Math.floor(Date.parse("2026-11-05T07:00:00Z") / 1000) },
      { event_type: "page.created", events_consumed: 1, last_event_at: Math.floor(Date.parse("2026-11-03T07:00:00Z") / 1000) },
    ]);
  });

  test("allowlist: no canary secret, token, key id, bot, icon, title, url or property ever appears", async () => {
    const { h, req } = setup();
    const r = await h.status(req({ query: { workspaceId: "ws_1" } }), CTX);
    expect(JSON.stringify(r.body)).not.toMatch(/CANARY|tok_secret|access_token|bot_id|workspace_icon|properties/);
    expect(Object.keys(r.body as object).sort()).toEqual(
      ["comment_count", "database_count", "database_row_count", "installed_at", "last_polled_at", "page_count", "per_event_type", "polling_cursor", "recorded", "workspace_id", "workspace_name"],
    );
  });

  test("free-text error fields in stored rows never appear (canary in last_error and error_message)", async () => {
    const data: Record<string, Array<Record<string, unknown>>> = seed();
    data["notion_sync_state"]![0] = { ...data["notion_sync_state"]![0]!, last_error: "CANARY_ERR customer@example.com", error_message: "CANARY_ERR_MSG" };
    data["notion_polling_cursor"]![0] = { ...data["notion_polling_cursor"]![0]!, last_error: "CANARY_ERR_CURSOR vendor said: Acme Q4 plan" };
    const { h, req } = setup(data);
    const r = await h.status(req({ query: { workspaceId: "ws_1" } }), CTX);
    expect(JSON.stringify(r.body)).not.toMatch(/CANARY|customer@example|vendor said/);
    expect(Object.keys(r.body as object).some((k) => /error/i.test(k))).toBe(false);
  });

  test("the handler selects no credential column from any table", async () => {
    const seen: string[][] = [];
    const tables: BffTables = {
      async query(_n, _f, opts) { seen.push(opts?.select ?? ["*"]); return { rows: [], cursor: null }; },
    };
    await makeBffHandlers({ tablesFor: () => tables }).status({ query: { workspaceId: "ws_1" } } as never, CTX);
    const cols = seen.flat();
    expect(cols).not.toContain("*");
    for (const banned of ["access_token_ct", "access_token_key_id", "bot_id", "workspace_icon", "properties_snapshot"]) expect(cols).not.toContain(banned);
  });

  test("no row in sync state or cursor: recorded false, zero counts, no entity query", async () => {
    const queried: string[] = [];
    const inner = stub(seed());
    const tables: BffTables = { query: (n, f, o) => (queried.push(n), inner.query(n, f, o)) };
    const r = await makeBffHandlers({ tablesFor: () => tables }).status({ query: { workspaceId: "ws_nope" } } as never, CTX);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      workspace_id: "ws_nope", recorded: false, workspace_name: "", page_count: 0, database_count: 0, database_row_count: 0, comment_count: 0, per_event_type: [],
    });
    expect(queried.sort()).toEqual(["notion_polling_cursor", "notion_sync_state"]);
  });

  test("missing id is 400", async () => {
    const { h, req } = setup();
    expect((await h.status(req({ query: {} }), CTX)).status).toBe(400);
    expect((await h.status(req({ query: { workspaceId: "  " } }), CTX)).status).toBe(400);
  });

  test("a gateway that ignores the filter does not leak another workspace's rows", async () => {
    const data = seed();
    const tables: BffTables = { async query(name) { return { rows: data[name as keyof typeof data] ?? [], cursor: null }; } };
    const r = await makeBffHandlers({ tablesFor: () => tables }).status({ query: { workspaceId: "ws_1" } } as never, CTX);
    const b = r.body as Record<string, unknown>;
    expect(b["page_count"]).toBe(2);
    expect(JSON.stringify(b)).not.toContain("Other");
  });
});

describe("registration and manifest", () => {
  test("registers exactly the manifest's declared endpoint paths", () => {
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "notion");
    const declared = manifest.external_endpoints ?? [];
    // registerBff serves the status route; the outbound routes are registered by registerRoutes (test/routes.test.ts).
    expect([...bff.registeredPaths()]).toEqual([SYNC_STATUS_PATH]);
    expect(declared.map((e) => e.path)).toContain(SYNC_STATUS_PATH);
    for (const e of declared) expect(e.auth).toBe("operator-jwt");
  });

  test("external_endpoints are declared in openapi.yaml with the same method", async () => {
    const yaml = await Bun.file(new URL("../openapi.yaml", import.meta.url)).text();
    for (const e of manifest.external_endpoints ?? []) {
      const openapiPath = e.path.replace(/:(\w+)/g, "{$1}");
      const m = new RegExp(`^  ${openapiPath.replace(/[{}]/g, "\\$&")}:\\n    ${e.method.toLowerCase()}:`, "m");
      expect(yaml).toMatch(m);
    }
  });

  test("no polling, backfill, install or comment route is declared as an external endpoint", () => {
    const paths = (manifest.external_endpoints ?? []).map((e) => e.path);
    for (const p of ["/sync/backfill", "/sync/token-check", "/install", "/uninstall", "/comments", "/pages/:page_id", "/databases/:database_id"]) expect(paths).not.toContain(p);
  });

  test("no feature_flags are declared: nothing reads them", () => {
    expect((manifest as unknown as { feature_flags?: unknown }).feature_flags).toBeUndefined();
  });

  test("this page needs tables read _self; the write grant is for the call counter, and the status route writes nothing", () => {
    expect(manifest.permissions).toContainEqual({ domain: "tables", action: "read", qualifier: "_self" });
    expect(manifest.permissions).toContainEqual({ domain: "tables", action: "write", qualifier: "_self" });
  });

  test("no webhookIngress is declared", () => {
    expect((manifest as unknown as { webhookIngress?: unknown }).webhookIngress).toBeUndefined();
  });
});
