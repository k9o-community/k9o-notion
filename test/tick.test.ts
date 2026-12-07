/**
 * k9o-notion 2.0.0: the stateless tick, the store, the transport and the migration.
 *
 * Every tick() call below is a fresh invocation: the only thing shared between two calls is the in-memory stand-in for
 * the extension's tables. If a tick relied on module memory, the second call would re-emit what the first wrote.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import type { ExtensionClient } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { tick, tokenHealthCheck, notionBackfillTick, queryNotion } from "../src/main.ts";
import { refusingSender, senderFor, type AuthenticatedSender, type SenderRequest } from "../src/transport.ts";
import { NotionErrorCode } from "../src/errors.ts";
import { migrationColumns, migrationUniqueKeys } from "./migration-columns.ts";

// ---------------------------------------------------------------------------
// Stand-ins
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Write = { op: "upsert" | "update"; table: string; values: Row[]; conflictTarget?: string[] };

const KEYS: Record<string, string[]> = {
  notion_events: ["event_key"],
  notion_pages: ["workspace_id", "page_id"],
  notion_databases: ["workspace_id", "database_id"],
  notion_database_rows: ["workspace_id", "row_page_id"],
  notion_comments: ["workspace_id", "comment_id"],
  notion_polling_cursor: ["workspace_id"],
  notion_sync_state: ["workspace_id"],
};

/** The extension's tables, kept apart from any one invocation. */
function makeTables() {
  const data = new Map<string, Row[]>();
  const writes: Write[] = [];
  const rowsOf = (t: string): Row[] => {
    if (!data.has(t)) data.set(t, []);
    return data.get(t)!;
  };
  const matches = (row: Row, filter: Record<string, unknown>): boolean =>
    Object.entries(filter).every(([k, v]) => (Array.isArray(v) ? v.includes(row[k]) : row[k] === v));
  const tables = {
    async query(table: string, filter: Record<string, unknown>, opts: { select?: string[]; limit?: number } = {}) {
      const rows = rowsOf(table).filter((r) => matches(r, filter)).slice(0, opts.limit ?? 1000);
      return { rows: rows.map((r) => (opts.select ? Object.fromEntries(opts.select.map((c) => [c, r[c]])) : { ...r })), rowCount: rows.length };
    },
    async upsert(table: string, values: Row | Row[], opts: { conflictTarget?: string[]; update?: string[] } = {}) {
      const list = Array.isArray(values) ? values : [values];
      writes.push({ op: "upsert", table, values: list.map((v) => ({ ...v })), ...(opts.conflictTarget ? { conflictTarget: opts.conflictTarget } : {}) });
      for (const v of list) {
        const key = opts.conflictTarget ?? KEYS[table] ?? [];
        const hit = rowsOf(table).find((r) => key.every((k) => r[k] === v[k]));
        if (!hit) {
          rowsOf(table).push({ ...v });
          continue;
        }
        for (const [k, val] of Object.entries(v)) if (!opts.update || opts.update.includes(k)) hit[k] = val;
      }
      return { rowCount: list.length };
    },
    async update(table: string, filter: Record<string, unknown>, set: Row) {
      writes.push({ op: "update", table, values: [set] });
      for (const r of rowsOf(table)) if (matches(r, filter)) Object.assign(r, set);
      return { rowCount: 1 };
    },
  };
  return { tables, data, writes, rowsOf };
}

function makeClient(tables: unknown): { client: ExtensionClient; audit: string[] } {
  const audit: string[] = [];
  const client = {
    tables,
    audit: { emit: async (eventType: string) => { audit.push(eventType); } },
  } as unknown as ExtensionClient;
  return { client, audit };
}

/** A Notion that answers the platform send route: searches, comments and /users/me. */
function makeNotion(state: { objects: Row[]; comments?: Record<string, Row[]>; status?: number }) {
  const requests: { role: string; request: SenderRequest }[] = [];
  const sender: AuthenticatedSender = {
    async send(role, request) {
      requests.push({ role, request });
      if (state.status && state.status !== 200) return { status: state.status, headers: {}, body: "{}" };
      if (request.path === "/v1/users/me") {
        return { status: 200, headers: {}, body: JSON.stringify({ id: "bot-1", bot: { workspace_name: "Acme" } }) };
      }
      if (request.path === "/v1/search") {
        const sorted = [...state.objects].sort((a, b) => String(b["last_edited_time"]).localeCompare(String(a["last_edited_time"])));
        return { status: 200, headers: {}, body: JSON.stringify({ results: sorted, has_more: false, next_cursor: null }) };
      }
      if (request.path.startsWith("/v1/comments")) {
        const pageId = decodeURIComponent(/block_id=([^&]+)/.exec(request.path)?.[1] ?? "");
        return { status: 200, headers: {}, body: JSON.stringify({ results: state.comments?.[pageId] ?? [] }) };
      }
      return { status: 200, headers: {}, body: JSON.stringify({ object: "page", id: "page-new", url: "u" }) };
    },
  };
  return { sender, requests };
}

const page = (id: string, edited: string, title = "T"): Row => ({
  object: "page",
  id,
  parent: { type: "workspace", workspace: true },
  archived: false,
  url: `https://notion.so/${id}`,
  created_time: "2026-05-01T10:00:00.000Z",
  last_edited_time: edited,
  properties: { title: { title: [{ plain_text: title, type: "text" }] } },
});
const dbRow = (id: string, edited: string): Row => ({
  ...page(id, edited),
  parent: { type: "database_id", database_id: "db-1" },
});
const comment = (id: string, pageId: string): Row => ({
  id,
  parent: { type: "page_id", page_id: pageId },
  discussion_id: "disc-1",
  created_time: "2026-05-20T12:00:00.000Z",
  rich_text: [{ plain_text: "secret words in a comment", type: "text" }],
});

const T1 = "2026-05-16T14:00:00.000Z";
const T2 = "2026-05-17T09:00:00.000Z";

// ---------------------------------------------------------------------------
// tick
// ---------------------------------------------------------------------------

describe("tick: a fresh invocation each time", () => {
  test("the first tick emits created and writes the rows; a second tick in a new invocation emits nothing", async () => {
    const store = makeTables();
    const notion = makeNotion({ objects: [page("p1", T1), dbRow("r1", T1)] });

    const first = await tick(makeClient(store.tables).client, { sender: notion.sender, nowMs: 1_000 });
    expect(first.map((e) => e.eventType).sort()).toEqual(["database_row.created", "page.created"]);
    expect(store.rowsOf("notion_pages").map((r) => r["page_id"])).toEqual(["p1"]);
    expect(store.rowsOf("notion_database_rows").map((r) => r["row_page_id"])).toEqual(["r1"]);
    expect(store.rowsOf("notion_events")).toHaveLength(2);

    // New client, new sender, same tables: nothing but the tables carried over.
    const second = await tick(makeClient(store.tables).client, { sender: makeNotion({ objects: [page("p1", T1), dbRow("r1", T1)] }).sender, nowMs: 2_000 });
    expect(second).toEqual([]);
    expect(store.rowsOf("notion_events")).toHaveLength(2);
  });

  test("an edit after the first tick is an update, once", async () => {
    const store = makeTables();
    await tick(makeClient(store.tables).client, { sender: makeNotion({ objects: [page("p1", T1)] }).sender, nowMs: 1_000 });

    const edited = makeNotion({ objects: [page("p1", T2, "Renamed")] });
    const second = await tick(makeClient(store.tables).client, { sender: edited.sender, nowMs: 2_000 });
    expect(second.map((e) => e.eventType)).toEqual(["page.updated"]);
    expect(store.rowsOf("notion_pages")[0]?.["title"]).toBe("Renamed");
    expect(store.rowsOf("notion_events").map((r) => r["event_key"]).sort()).toEqual([`p1:${T1}`, `p1:${T2}`]);

    const third = await tick(makeClient(store.tables).client, { sender: edited.sender, nowMs: 3_000 });
    expect(third).toEqual([]);
  });

  test("the cursor is stored, and written after the rows", async () => {
    const store = makeTables();
    await tick(makeClient(store.tables).client, { sender: makeNotion({ objects: [page("p1", T1)] }).sender, nowMs: 5_000 });
    const cursor = store.rowsOf("notion_polling_cursor")[0]!;
    expect(cursor["workspace_id"]).toBe("bot-1");
    expect(cursor["last_edited_cursor"]).toBe(T1);
    expect(cursor["backoff_delay_ms"]).toBe(0);
    expect(cursor["backoff_until"]).toBeNull();

    const order = store.writes.map((w) => w.table);
    expect(order.lastIndexOf("notion_pages")).toBeLessThan(order.lastIndexOf("notion_polling_cursor"));
    expect(order.lastIndexOf("notion_events")).toBeLessThan(order.lastIndexOf("notion_polling_cursor"));
  });

  test("a tick that dies before the cursor is written repeats its work and writes the same rows", async () => {
    const store = makeTables();
    const notion = makeNotion({ objects: [page("p1", T1)] });
    const failing = {
      ...store.tables,
      async upsert(table: string, values: Row | Row[], opts: { conflictTarget?: string[]; update?: string[] }) {
        if (table === "notion_polling_cursor") throw new Error("connection reset");
        return store.tables.upsert(table, values, opts);
      },
    };
    await expect(tick(makeClient(failing).client, { sender: notion.sender, nowMs: 1_000 })).rejects.toThrow("connection reset");
    expect(store.rowsOf("notion_polling_cursor")).toHaveLength(0);

    const retry = await tick(makeClient(store.tables).client, { sender: notion.sender, nowMs: 2_000 });
    // The rows were written before the failure, so the repeat finds them stored and emits nothing new; none duplicate.
    expect(retry).toEqual([]);
    expect(store.rowsOf("notion_pages")).toHaveLength(1);
    expect(store.rowsOf("notion_events")).toHaveLength(1);
    expect(store.rowsOf("notion_polling_cursor")[0]?.["last_edited_cursor"]).toBe(T1);
  });

  test("comments: emitted once, never stored with their text", async () => {
    const store = makeTables();
    const notion = makeNotion({ objects: [page("p1", T1)], comments: { p1: [comment("c1", "p1")] } });
    const first = await tick(makeClient(store.tables).client, { sender: notion.sender, nowMs: 1_000 });
    expect(first.filter((e) => e.eventType === "comment.created")).toHaveLength(1);
    expect(store.rowsOf("notion_comments")).toHaveLength(1);

    // The page is edited again, the same comment is listed again: not a second comment.
    const again = makeNotion({ objects: [page("p1", T2)], comments: { p1: [comment("c1", "p1")] } });
    const second = await tick(makeClient(store.tables).client, { sender: again.sender, nowMs: 2_000 });
    expect(second.map((e) => e.eventType)).toEqual(["page.updated"]);
    expect(store.rowsOf("notion_comments")).toHaveLength(1);
  });

  test("no page body, property value or comment text reaches a table", async () => {
    const store = makeTables();
    const withProps = { ...dbRow("r1", T1), properties: { Name: { title: [{ plain_text: "Row", type: "text" }] }, Status: { select: { name: "SECRET-STATUS" } } } };
    const notion = makeNotion({ objects: [page("p1", T1, "Visible title"), withProps], comments: { p1: [comment("c1", "p1")] } });
    await tick(makeClient(store.tables).client, { sender: notion.sender, nowMs: 1_000 });
    const dump = JSON.stringify(store.writes);
    expect(dump).not.toContain("SECRET-STATUS");
    expect(dump).not.toContain("secret words in a comment");
    expect(dump).toContain("Visible title");
    for (const w of store.writes) {
      for (const v of w.values) {
        expect(Object.keys(v)).not.toContain("properties_snapshot");
        expect(Object.keys(v)).not.toContain("rich_text_summary");
      }
    }
  });

  test("workspace row holds the bot id and name and nothing credential-shaped", async () => {
    const store = makeTables();
    await tick(makeClient(store.tables).client, { sender: makeNotion({ objects: [] }).sender, nowMs: 1_000 });
    const row = store.rowsOf("notion_sync_state")[0]!;
    expect(row["workspace_id"]).toBe("bot-1");
    expect(row["workspace_name"]).toBe("Acme");
    expect(Object.keys(row).filter((k) => /token|secret|ct$|key|credential/i.test(k))).toEqual([]);
  });
});

describe("tick: rate limit", () => {
  test("a 429 stores the backoff; the next invocation skips Notion until it lapses", async () => {
    const store = makeTables();
    const limited = makeNotion({ objects: [page("p1", T1)], status: 429 });
    // The workspace row does not exist yet, so /users/me is also limited: seed it so the failure is the search.
    store.rowsOf("notion_sync_state").push({ workspace_id: "bot-1", workspace_name: "Acme" });

    const { client, audit } = makeClient(store.tables);
    await expect(tick(client, { sender: limited.sender, nowMs: 100_000 })).rejects.toMatchObject({ code: NotionErrorCode.NOTION_API_RATE_LIMITED });
    expect(audit).toContain("extension.notion.polling.rate_limited_backoff");
    const cursor = store.rowsOf("notion_polling_cursor")[0]!;
    expect(cursor["backoff_delay_ms"]).toBe(5_000);
    expect(new Date(String(cursor["backoff_until"])).getTime()).toBe(105_000);

    // A new invocation inside the window does not call Notion at all.
    const quiet = makeNotion({ objects: [page("p1", T1)] });
    expect(await tick(makeClient(store.tables).client, { sender: quiet.sender, nowMs: 102_000 })).toEqual([]);
    expect(quiet.requests).toHaveLength(0);

    // After the window it polls, and a success clears the stored backoff.
    const out = await tick(makeClient(store.tables).client, { sender: quiet.sender, nowMs: 106_000 });
    expect(out.map((e) => e.eventType)).toEqual(["page.created"]);
    const cleared = store.rowsOf("notion_polling_cursor")[0]!;
    expect(cleared["backoff_delay_ms"]).toBe(0);
    expect(cleared["backoff_until"]).toBeNull();
  });

  test("a second 429 doubles the stored delay", async () => {
    const store = makeTables();
    store.rowsOf("notion_sync_state").push({ workspace_id: "bot-1", workspace_name: "Acme" });
    const limited = makeNotion({ objects: [], status: 429 });
    await expect(tick(makeClient(store.tables).client, { sender: limited.sender, nowMs: 100_000 })).rejects.toBeDefined();
    await expect(tick(makeClient(store.tables).client, { sender: limited.sender, nowMs: 106_000 })).rejects.toBeDefined();
    expect(store.rowsOf("notion_polling_cursor")[0]?.["backoff_delay_ms"]).toBe(10_000);
  });
});

// ---------------------------------------------------------------------------
// The transport: the extension names a path and a role, never a host or a credential
// ---------------------------------------------------------------------------

describe("transport", () => {
  test("every request goes to the notion-api role with a path, no URL and no Authorization header", async () => {
    const store = makeTables();
    const notion = makeNotion({ objects: [page("p1", T1)], comments: { p1: [] } });
    const { client } = makeClient(store.tables);
    await tick(client, { sender: notion.sender, nowMs: 1_000 });
    await notionBackfillTick(client, { sender: notion.sender });
    expect(notion.requests.length).toBeGreaterThan(2);
    for (const { role, request } of notion.requests) {
      expect(role).toBe("notion-api");
      expect(request.path.startsWith("/v1/")).toBe(true);
      expect(request.path).not.toContain("://");
      expect(Object.keys(request.headers ?? {}).map((h) => h.toLowerCase())).not.toContain("authorization");
      expect(JSON.stringify(request)).not.toMatch(/api\.notion\.com/);
    }
  });

  test("with no credentials namespace the sender refuses with NOTION_CREDENTIAL_UNAVAILABLE and makes no request", async () => {
    const { client } = makeClient(makeTables().tables);
    expect(senderFor(client)).toBe(refusingSender);
    await expect(tokenHealthCheck(client)).rejects.toMatchObject({ code: NotionErrorCode.NOTION_CREDENTIAL_UNAVAILABLE });
    await expect(queryNotion({ path: "/users/me" }, client)).rejects.toMatchObject({ code: NotionErrorCode.NOTION_CREDENTIAL_UNAVAILABLE });
  });

  test("a platform credentials namespace is used when the client has one", async () => {
    const calls: { role: string; method: string; url: string }[] = [];
    const client = {
      tables: makeTables().tables,
      audit: { emit: async () => {} },
      credentials: {
        async send(role: string, req: { method: string; url: string }) {
          calls.push({ role, method: req.method, url: req.url });
          return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify({ object: "page", id: "x", url: "u" })) };
        },
      },
    } as unknown as ExtensionClient;
    const out = (await queryNotion({ path: "/pages", method: "POST", body: {} }, client)) as { id: string };
    expect(out.id).toBe("x");
    expect(calls).toEqual([{ role: "notion-api", method: "POST", url: "https://api.notion.com/v1/pages" }]);
  });

  test("a 401 reads as a refused credential, not a retry", async () => {
    const sender = makeNotion({ objects: [], status: 401 }).sender;
    await expect(tick(makeClient(makeTables().tables).client, { sender })).rejects.toMatchObject({ code: NotionErrorCode.NOTION_OAUTH_REVOKED });
  });
});

// ---------------------------------------------------------------------------
// Nothing in src holds a credential
// ---------------------------------------------------------------------------

describe("no credential in the extension", () => {
  const srcFiles = readdirSync(new URL("../src/", import.meta.url)).filter((f) => f.endsWith(".ts"));
  const source = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  test("no kibo call, no k9o.fetch, no client secret, the Notion host named only in the transport", () => {
    for (const f of srcFiles) {
      const c = code(source(f));
      expect(c, f).not.toMatch(/\bkibo\./);
      expect(c, f).not.toMatch(/\bk9o\.fetch\b/);
      expect(c, f).not.toMatch(/NOTION_(OAUTH_)?CLIENT_SECRET|clientSecret/);
      // The one bound host is named once, in the transport, because core checks every send's url against the binding.
      if (!f.endsWith("transport.ts")) expect(c, f).not.toMatch(/api\.notion\.com/);
      expect(c, f).not.toMatch(/\baccess_?token\b/i);
    }
  });

  test("no module-level mutable state", () => {
    for (const f of srcFiles) expect(code(source(f)), f).not.toMatch(/^let\s+_/m);
  });

  test("the OAuth files are gone", () => {
    expect(srcFiles).not.toContain("oauth.ts");
    expect(srcFiles).not.toContain("oauth-redirect.ts");
  });
});

// ---------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------

describe("migrations", () => {
  test("notion_sync_state has no credential column after the migrations", () => {
    const cols = migrationColumns().get("notion_sync_state")!;
    expect([...cols].sort()).toEqual(["bot_id", "installed_at", "workspace_icon", "workspace_id", "workspace_name"]);
  });

  test("no table keeps page text: the snapshot and comment-text columns are dropped", () => {
    const all = migrationColumns();
    expect(all.get("notion_database_rows")!.has("properties_snapshot")).toBe(false);
    expect(all.get("notion_comments")!.has("rich_text_summary")).toBe(false);
    expect(all.get("notion_database_rows")!.has("row_page_id")).toBe(true);
    expect(all.get("notion_comments")!.has("comment_id")).toBe(true);
  });

  test("notion_polling_cursor carries the backoff", () => {
    const cols = migrationColumns().get("notion_polling_cursor")!;
    expect(cols.has("backoff_until")).toBe(true);
    expect(cols.has("backoff_delay_ms")).toBe(true);
  });

  test("no migration creates a function, trigger, procedure, event trigger or extension (the platform refuses persisted code)", () => {
    for (const f of readdirSync(new URL("../migrations/", import.meta.url)).filter((n) => n.endsWith(".up.sql"))) {
      const sql = readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8");
      expect(sql, f).not.toMatch(/\bCREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|TRIGGER|PROCEDURE|EVENT\s+TRIGGER|EXTENSION)\b/i);
    }
  });

  test("every column a tick writes is a migration column and every conflict target is a key", async () => {
    const columns = migrationColumns();
    const uniques = migrationUniqueKeys();
    const store = makeTables();
    const notion = makeNotion({
      objects: [page("p1", T1), dbRow("r1", T1), { object: "database", id: "d1", parent: { type: "page_id", page_id: "p1" }, archived: false, url: "u", created_time: T1, last_edited_time: T1, title: [{ plain_text: "DB" }], properties: {} }],
      comments: { p1: [comment("c1", "p1")] },
    });
    store.rowsOf("notion_sync_state").length = 0;
    await tick(makeClient(store.tables).client, { sender: notion.sender, nowMs: 1_000 });
    // a rate-limited tick writes the backoff
    const limited = makeNotion({ objects: [], status: 429 });
    await expect(tick(makeClient(store.tables).client, { sender: limited.sender, nowMs: 50_000 })).rejects.toBeDefined();

    expect([...new Set(store.writes.map((w) => w.table))].sort()).toEqual(Object.keys(KEYS).sort());
    for (const w of store.writes) {
      const known = columns.get(w.table);
      expect(known, `${w.table} is a migration table`).toBeDefined();
      for (const v of w.values) for (const k of Object.keys(v)) expect(known!.has(k), `${w.table}.${k}`).toBe(true);
      if (w.conflictTarget) {
        const ok = (uniques.get(w.table) ?? []).some((u) => u.length === w.conflictTarget!.length && u.every((c) => w.conflictTarget!.includes(c)));
        expect(ok, `${w.table} conflict target ${w.conflictTarget.join(",")}`).toBe(true);
      }
    }
  });
});

describe("manifest", () => {
  test("declares the tables it writes", () => {
    for (const t of Object.keys(KEYS)) expect(manifest.schema?.tables).toContain(t);
  });
});
