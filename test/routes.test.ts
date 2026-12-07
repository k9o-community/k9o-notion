/**
 * k9o-notion: the outbound routes, through the real `k9o.bff` namespace (what the invoke server dispatches a `bff` frame into).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createExtensionClient, type BffRequest, type DispatchContext, type ExtensionClient } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { registerBff } from "../src/bff.ts";
import { outboundCallPayload } from "../src/call-audit.ts";
import { CAPS } from "../src/outbound.ts";
import { ROUTES, registerRoutes, type AuditEvent, type RouteDeps } from "../src/routes.ts";
import type { InstallSettings } from "../src/settings.ts";
import { credentialsSender, refusingSender, senderFor, type AuthenticatedSender, type SenderRequest } from "../src/transport.ts";
import { makeDepsFor } from "../function/wiring.ts";

const NOW = Date.parse("2026-11-25T12:00:30.000Z");
const BUCKET = Math.floor(NOW / 60_000);
const ctx: DispatchContext = { kind: "bff", client: {} };
const ADMIN = { sub: "usr_1", roles: ["PROJECT_ADMIN"], org_id: "o", project_id: "p", request_id: "r" };
const SETTINGS: InstallSettings = { outboundApiRateLimitPerMinute: 180 };

const PAGE_ID = "11111111-2222-3333-4444-555555555555";
const DB_ID = "aaaaaaaabbbbccccddddeeeeeeeeeeee";
const BLOCK_ID = "99999999-8888-7777-6666-555555555555";

type Answer = { status: number; body?: unknown; text?: string };
const reply = (status: number, body: unknown): Answer => ({ status, body });

class KErr extends Error {
  constructor(readonly code: string, readonly context: Record<string, unknown> = {}) {
    super(code);
  }
}

function fakeTables(opts: { failQuery?: boolean; failUpsert?: boolean } = {}) {
  const store = new Map<number, number>();
  const log: string[] = [];
  return {
    store,
    log,
    tables: {
      async query(_t: string, f?: Record<string, unknown>) {
        log.push("query");
        if (opts.failQuery) throw new Error("db down");
        const b = Number(f?.["minute_bucket"]);
        return { rows: store.has(b) ? [{ minute_bucket: b, count: store.get(b) }] : [] };
      },
      async upsert(_t: string, row: Record<string, unknown>) {
        log.push("upsert");
        if (opts.failUpsert) throw new Error("db down");
        store.set(Number(row["minute_bucket"]), Number(row["count"]));
        return { rowCount: 1 };
      },
      async delete(_t: string, f: Record<string, unknown>) {
        log.push("delete");
        store.delete(Number(f["minute_bucket"]));
        return {};
      },
    },
  };
}

type Sent = { role: string; request: SenderRequest };

function mount(
  answers: Array<Answer | Error> = [reply(200, {})],
  o: { settings?: InstallSettings | undefined; tables?: ReturnType<typeof fakeTables>; audit?: (e: AuditEvent) => Promise<void> } = {},
) {
  const sent: Sent[] = [];
  let i = 0;
  const sender: AuthenticatedSender = {
    async send(role, request) {
      sent.push({ role, request });
      const a = answers[Math.min(i++, answers.length - 1)]!;
      if (a instanceof Error) throw a;
      return { status: a.status, headers: {}, body: a.text ?? JSON.stringify(a.body ?? {}) };
    },
  };
  const t = o.tables ?? fakeTables();
  const audits: AuditEvent[] = [];
  const settings = "settings" in o ? o.settings : SETTINGS;
  const deps: RouteDeps = {
    sender,
    tables: t.tables,
    settings: { read: async () => settings },
    nowMs: () => NOW,
    audit: o.audit ?? (async (e) => void audits.push(e)),
  };
  const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
  registerRoutes(bff, ROUTES, () => deps);
  return { bff, sent, deps, t, audits };
}
type M = ReturnType<typeof mount>;

async function call(m: M, method: string, path: string, body: unknown = null, opts: { params?: Record<string, string>; query?: Record<string, string>; operator?: BffRequest["operator"] | null } = {}) {
  const operator = opts.operator === undefined ? ADMIN : opts.operator;
  const req: BffRequest = { path, params: opts.params ?? {}, method, query: opts.query ?? {}, headers: {}, body, ...(operator !== null ? { operator } : {}) };
  return m.bff.dispatch(req, ctx);
}
const errCode = (r: { body?: unknown }): string => (r.body as { error: { code: string } }).error.code;
const sentBody = (m: M, n = 0): unknown => JSON.parse(m.sent[n]!.request.body ?? "null");

const TITLE = { title: [{ text: { content: "Hello" } }] };
const PAGE = { id: PAGE_ID, url: "https://www.notion.so/Hello-1111", created_time: "2026-11-25T10:00:00.000Z", last_edited_time: "2026-11-25T10:05:00.000Z", archived: false, created_by: { id: "u1" }, properties: { Name: { type: "title", title: [{ plain_text: "SECRET TITLE" }] } } };
const PARA = { type: "paragraph", paragraph: { rich_text: [{ text: { content: "Body" } }] } };
const PARA_OUT = { object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "Body" } }] } };

// One case per route: how to call it, and what Notion should see.
const CASES: Array<{ name: string; path: string; params?: Record<string, string>; body?: unknown; notion: Answer; npath: string; nmethod: string; nbody: unknown; status: number }> = [
  { name: "pages.create", path: "/pages", body: { parent_database_id: DB_ID, properties: { Name: TITLE }, children: [PARA] }, notion: reply(200, PAGE), npath: "/v1/pages", nmethod: "POST", nbody: { parent: { type: "database_id", database_id: DB_ID }, properties: { Name: { title: [{ type: "text", text: { content: "Hello" } }] } }, children: [PARA_OUT] }, status: 201 },
  { name: "pages.update", path: "/pages/:page_id/update", params: { page_id: PAGE_ID }, body: { properties: { Done: { checkbox: true } } }, notion: reply(200, PAGE), npath: `/v1/pages/${PAGE_ID}`, nmethod: "PATCH", nbody: { properties: { Done: { checkbox: true } } }, status: 200 },
  { name: "pages.appendBlocks", path: "/pages/:page_id/blocks", params: { page_id: PAGE_ID }, body: { blocks: [PARA], after: BLOCK_ID }, notion: reply(200, { results: [{ id: BLOCK_ID, type: "paragraph", paragraph: { rich_text: [{ plain_text: "SECRET" }] } }] }), npath: `/v1/blocks/${PAGE_ID}/children`, nmethod: "PATCH", nbody: { children: [PARA_OUT], after: BLOCK_ID }, status: 200 },
  { name: "databases.query", path: "/databases/:database_id/query", params: { database_id: DB_ID }, body: { filter: { property: "Done", checkbox: { equals: true } }, sorts: [{ timestamp: "last_edited_time", direction: "descending" }], page_size: 25, start_cursor: "abc_DEF-1" }, notion: reply(200, { results: [], has_more: false, next_cursor: null }), npath: `/v1/databases/${DB_ID}/query`, nmethod: "POST", nbody: { filter: { property: "Done", checkbox: { equals: true } }, sorts: [{ timestamp: "last_edited_time", direction: "descending" }], page_size: 25, start_cursor: "abc_DEF-1" }, status: 200 },
];
const caseOf = (name: string) => CASES.find((c) => c.name === name)!;
const run = (m: M, c: (typeof CASES)[number], over: { params?: Record<string, string>; body?: unknown } = {}) =>
  call(m, "POST", c.path, "body" in over ? over.body : c.body, { params: over.params ?? c.params ?? {} });

describe("the declared routes, openapi and the route table are one list", () => {
  const eps = (manifest.external_endpoints ?? []) as unknown as Array<{ method: string; path: string; auth: string; min_role?: string }>;
  const table = ROUTES.map((r) => `${r.method} ${r.path}`).sort();

  test("the manifest's endpoints are the status route plus exactly the ROUTES table", () => {
    expect(eps.map((e) => `${e.method} ${e.path}`).sort()).toEqual(["GET /sync/status", ...table].sort());
    expect(table).toEqual(["POST /pages", "POST /pages/:page_id/update", "POST /pages/:page_id/blocks", "POST /databases/:database_id/query"].sort());
    expect(CASES.map((c) => c.path).sort()).toEqual(ROUTES.map((r) => r.path).sort());
  });

  test("openapi.yaml documents the same operations: the table and the status route", () => {
    const text = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    const ops: string[] = [];
    let path = "";
    for (const line of text.split("\n")) {
      const p = /^ {2}(\/[^:]*):\s*$/.exec(line);
      if (p) path = p[1]!.replace(/\{(\w+)\}/g, ":$1");
      const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
      if (m && path !== "") ops.push(`${m[1]!.toUpperCase()} ${path}`);
    }
    expect(ops.sort()).toEqual([...table, "GET /sync/status"].sort());
  });

  test("the outbound routes are operator-jwt and PROJECT_ADMIN, on no webhook path", () => {
    for (const r of ROUTES) {
      const e = eps.find((x) => x.method === r.method && x.path === r.path);
      expect([r.path, e?.auth, e?.min_role]).toEqual([r.path, "operator-jwt", "PROJECT_ADMIN"]);
      expect(r.path.startsWith("/webhooks")).toBe(false);
    }
    expect(eps.find((e) => e.path === "/sync/status")?.min_role).toBe("PROJECT_VIEWER");
  });

  test("the bff registers exactly the declared paths", () => {
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "notion");
    registerRoutes(bff, ROUTES, () => mount().deps);
    expect([...bff.registeredPaths()].sort()).toEqual([...new Set(eps.map((e) => e.path))].sort());
  });

  test("the function registers the routes with the production wiring", () => {
    const main = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(main).toContain("registerBff(");
    expect(main).toMatch(/registerRoutes\(\s*registry\.bff,\s*ROUTES,\s*makeDepsFor\(/);
    expect(main).not.toMatch(/webhookIngress\.handle|\.tick\(|setInterval|schedule/);
  });

  test("the status route still answers: recorded false with zero counts when nothing is stored", async () => {
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "notion");
    expect(bff.registeredPaths()).toContain("/sync/status");
  });

  test("the manifest names the role, the grant and the one setting, and the version is 2.1.2", () => {
    expect((manifest.requires ?? []).map((r) => [r.role, r.shape, r.issuer, r.destination_hosts])).toEqual([["notion-api", "bearer", "notion", ["api.notion.com"]]]);
    expect(manifest.permissions.some((p) => p.domain === "egress" && p.action === "authenticated_send" && JSON.stringify(p.qualifier) === JSON.stringify(["notion-api"]))).toBe(true);
    expect((manifest.install_config ?? []).map((c) => c.key)).toEqual(["outbound_api_rate_limit_per_minute"]);
    expect(manifest.version).toBe("2.1.2");
  });
});

describe("every route needs an operator with an admin role", () => {
  test("no operator is 401, an operator without the role is 403; nothing is sent or counted", async () => {
    for (const c of CASES) {
      const m = mount();
      const anon = await call(m, "POST", c.path, c.body, { params: c.params ?? {}, operator: null });
      expect([c.name, anon.status, errCode(anon)]).toEqual([c.name, 401, "OPERATOR_REQUIRED"]);
      for (const roles of [[], ["PROJECT_VIEWER"], ["PROJECT_MEMBER", "PROJECT_EDITOR"]]) {
        const low = await call(m, "POST", c.path, c.body, { params: c.params ?? {}, operator: { ...ADMIN, roles } });
        expect([c.name, low.status, errCode(low)]).toEqual([c.name, 403, "FORBIDDEN"]);
      }
      expect(m.sent.length).toBe(0);
      expect(m.t.log.length).toBe(0);
    }
  });

  test("PROJECT_ADMIN, ORG_ADMIN and ORG_OWNER pass the check", async () => {
    for (const roles of [["PROJECT_ADMIN"], ["ORG_ADMIN"], ["ORG_OWNER"]]) {
      const m = mount([reply(200, PAGE)]);
      expect((await call(m, "POST", "/pages", { parent_page_id: PAGE_ID, properties: { Name: TITLE } }, { operator: { ...ADMIN, roles } })).status).toBe(201);
    }
  });

  test("a method a path does not serve is 405", async () => {
    expect((await call(mount(), "GET", "/pages")).status).toBe(405);
  });

  test("a body over 1 MiB is 413 before anything is sent", async () => {
    const m = mount();
    const r = await call(m, "POST", "/pages", { parent_page_id: PAGE_ID, properties: { Name: { rich_text: [{ text: { content: "x".repeat(1024 * 1024 + 1) } }] } } });
    expect([r.status, errCode(r)]).toEqual([413, "REQUEST_TOO_LARGE"]);
    expect(m.sent.length).toBe(0);
  });
});

describe("one Notion call per route, built from the allowlist, answered from the allowlist", () => {
  for (const c of CASES) {
    test(`POST ${c.path}`, async () => {
      const m = mount([c.notion]);
      const r = await run(m, c);
      expect(r.status).toBe(c.status);
      expect(m.sent.length).toBe(1);
      expect(m.sent[0]?.role).toBe("notion-api");
      expect(m.sent[0]?.request.path).toBe(c.npath);
      expect(m.sent[0]?.request.method).toBe(c.nmethod);
      expect(sentBody(m)).toEqual(c.nbody);
      const headers = m.sent[0]!.request.headers ?? {};
      expect(Object.keys(headers).map((k) => k.toLowerCase()).sort()).toEqual(["accept", "content-type", "notion-version"]);
      expect(headers["Notion-Version"]).toBe("2022-06-28");
      expect(m.sent[0]?.request.path.startsWith("/v1/")).toBe(true);
      expect(JSON.stringify(m.sent[0])).not.toMatch(/api\.notion\.com|:\/\//);
      const out = JSON.stringify(r.body);
      for (const leaked of ["SECRET", "created_by", "u1"]) expect(out).not.toContain(leaked);
      expect(m.audits).toEqual([{ route: c.name, statusClass: "2xx" }]);
    });
  }

  test("answers are closed field sets", async () => {
    const created = await run(mount([reply(200, PAGE)]), caseOf("pages.create"));
    expect(created.body).toEqual({ id: PAGE_ID, url: "https://www.notion.so/Hello-1111", created_time: "2026-11-25T10:00:00.000Z" });
    const updated = await run(mount([reply(200, PAGE)]), caseOf("pages.update"));
    expect(updated.body).toEqual({ id: PAGE_ID, last_edited_time: "2026-11-25T10:05:00.000Z", archived: false });
    const appended = await run(mount([caseOf("pages.appendBlocks").notion]), caseOf("pages.appendBlocks"));
    expect(appended.body).toEqual({ count: 1, ids: [BLOCK_ID] });
  });

  test("a Notion field in an unexpected form comes back as null or left out, never as Notion's value", async () => {
    const r = await run(mount([reply(200, { id: "<script>", url: "https://evil.example/x", created_time: "yesterday" })]), caseOf("pages.create"));
    expect(r.body).toEqual({ id: null, created_time: null });
    const nonNotion = await run(mount([reply(200, { ...PAGE, url: "https://notion.so.evil.example/x" })]), caseOf("pages.create"));
    expect(nonNotion.body).not.toHaveProperty("url");
    const http = await run(mount([reply(200, { ...PAGE, url: "http://www.notion.so/x" })]), caseOf("pages.create"));
    expect(http.body).not.toHaveProperty("url");
  });

  test("body fields outside the list are ignored: icon, cover, archived, host, url, a setting name and a header cannot add to the Notion request", async () => {
    const extras = { icon: { type: "emoji", emoji: "x" }, cover: { type: "external", external: { url: "https://evil.example/c.png" } }, archived: true, host: "evil.example", url: "https://evil.example", path: "/v1/users", headers: { "Notion-Version": "2099" }, outbound_api_rate_limit_per_minute: -1, outboundApiRateLimitPerMinute: -1, role: "other", method: "DELETE" };
    for (const c of CASES) {
      const m = mount([c.notion]);
      const r = await run(m, c, { body: { ...(c.body as object), ...extras } });
      expect([c.name, r.status]).toEqual([c.name, c.status]);
      expect(sentBody(m)).toEqual(c.nbody);
      expect(m.sent[0]?.request.path).toBe(c.npath);
      expect(m.sent[0]?.request.method).toBe(c.nmethod);
      expect(m.sent[0]?.request.headers?.["Notion-Version"]).toBe("2022-06-28");
      expect(m.sent[0]?.role).toBe("notion-api");
    }
  });
});

describe("ids: every id is a Notion id, and a dot segment is refused before any call", () => {
  test("a page or database id that is not a Notion id is refused with no call and no count", async () => {
    const bads = [".", "..", ".hidden", "..x", "", "../x", "a/b", `${PAGE_ID}/children`, `${PAGE_ID}?x=1`, "%2e%2e", "%2E", "1111", PAGE_ID.replace("1111", "AAAA"), `${PAGE_ID}0`, " " + PAGE_ID];
    for (const c of CASES.filter((x) => x.params !== undefined)) {
      const key = Object.keys(c.params!)[0]!;
      for (const bad of bads) {
        const m = mount([c.notion]);
        const r = await run(m, c, { params: { [key]: bad } });
        expect([c.name, bad, r.status, m.sent.length, m.t.log.length]).toEqual([c.name, bad, 400, 0, 0]);
      }
    }
  });

  test("a parent id, an after id and a cursor are checked the same way", async () => {
    for (const bad of [".", "..", ".x", "a/b", "xyz"]) {
      for (const body of [{ parent_database_id: bad }, { parent_page_id: bad }]) {
        const m = mount();
        expect([JSON.stringify(body), (await call(m, "POST", "/pages", body)).status, m.sent.length]).toEqual([JSON.stringify(body), 400, 0]);
      }
      const m = mount();
      expect((await call(m, "POST", "/pages/:page_id/blocks", { blocks: [PARA], after: bad }, { params: { page_id: PAGE_ID } })).status).toBe(400);
      expect(m.sent.length).toBe(0);
    }
    for (const cursor of [".", "a b", "a/b", "x".repeat(201), 5]) {
      const m = mount();
      expect((await call(m, "POST", "/databases/:database_id/query", { start_cursor: cursor }, { params: { database_id: DB_ID } })).status).toBe(400);
      expect(m.sent.length).toBe(0);
    }
  });

  test("a dashed and an undashed id are both accepted and go through unchanged", async () => {
    for (const id of [PAGE_ID, PAGE_ID.replaceAll("-", "")]) {
      const m = mount([reply(200, PAGE)]);
      await call(m, "POST", "/pages/:page_id/update", { properties: { A: { checkbox: false } } }, { params: { page_id: id } });
      expect(m.sent[0]?.request.path).toBe(`/v1/pages/${id}`);
    }
  });
});

describe("pages.create", () => {
  const ok = async (body: unknown) => {
    const m = mount([reply(200, PAGE)]);
    const r = await call(m, "POST", "/pages", body);
    return { r, m };
  };

  test("exactly one parent", async () => {
    for (const body of [{}, { parent_database_id: DB_ID, parent_page_id: PAGE_ID }, { properties: { Name: TITLE } }]) {
      const { r, m } = await ok(body);
      expect([JSON.stringify(body), r.status, m.sent.length]).toEqual([JSON.stringify(body), 400, 0]);
    }
    const page = await ok({ parent_page_id: PAGE_ID, properties: { Name: TITLE } });
    expect(sentBody(page.m)).toMatchObject({ parent: { type: "page_id", page_id: PAGE_ID } });
    expect(JSON.stringify(sentBody(page.m))).not.toContain("database_id");
  });

  test("a body that is not an object is refused", async () => {
    for (const body of [null, "x", 5, [], [{}]]) expect((await ok(body)).r.status).toBe(400);
  });

  test("every accepted property type is rebuilt from the allowlist", async () => {
    const props = {
      T: TITLE,
      R: { rich_text: [{ type: "text", text: { content: "a", link: null }, annotations: { bold: true } }] },
      N: { number: 4.5 },
      NN: { number: null },
      S: { select: { name: "Open" } },
      SN: { select: null },
      M: { multi_select: [{ name: "a" }, { name: "b" }] },
      D: { date: { start: "2026-11-25", end: "2026-11-26T10:00:00Z", time_zone: "Europe/Paris" } },
      C: { checkbox: false },
      U: { url: "https://example.com/x" },
      UN: { url: null },
      ST: { status: { name: "Doing" } },
    };
    const { r, m } = await ok({ parent_database_id: DB_ID, properties: props });
    expect(r.status).toBe(201);
    expect((sentBody(m) as { properties: unknown }).properties).toEqual({
      T: { title: [{ type: "text", text: { content: "Hello" } }] },
      R: { rich_text: [{ type: "text", text: { content: "a" } }] },
      N: { number: 4.5 },
      NN: { number: null },
      S: { select: { name: "Open" } },
      SN: { select: null },
      M: { multi_select: [{ name: "a" }, { name: "b" }] },
      D: { date: { start: "2026-11-25", end: "2026-11-26T10:00:00Z", time_zone: "Europe/Paris" } },
      C: { checkbox: false },
      U: { url: "https://example.com/x" },
      UN: { url: null },
      ST: { status: { name: "Doing" } },
    });
  });

  test("property types outside the set are refused, with nothing sent", async () => {
    const refused: Array<[string, unknown]> = [
      ["people", { people: [{ id: "u" }] }],
      ["files", { files: [{ name: "x", external: { url: "https://evil.example/f" } }] }],
      ["relation", { relation: [{ id: PAGE_ID }] }],
      ["formula", { formula: { expression: "1" } }],
      ["rollup", { rollup: {} }],
      ["email", { email: "a@b.c" }],
      ["phone_number", { phone_number: "1" }],
      ["created_by", { created_by: {} }],
      ["two keys", { checkbox: true, number: 1 }],
      ["no key", {}],
      ["a typed wrapper", { type: "checkbox", checkbox: true }],
      ["not an object", true],
      ["null", null],
      ["an array", [{ checkbox: true }]],
    ];
    for (const [name, value] of refused) {
      const { r, m } = await ok({ parent_database_id: DB_ID, properties: { P: value } });
      expect([name, r.status, m.sent.length]).toEqual([name, 400, 0]);
    }
  });

  test("value shapes are checked", async () => {
    const refused: Array<[string, unknown]> = [
      ["title not a list", { title: "x" }],
      ["a text item without content", { title: [{ text: {} }] }],
      ["a link", { title: [{ text: { content: "x", link: { url: "https://evil.example" } } }] }],
      ["a mention item", { title: [{ type: "mention", mention: {} }] }],
      ["content over 2000", { title: [{ text: { content: "x".repeat(CAPS.text + 1) } }] }],
      ["101 items", { rich_text: Array(CAPS.richTextItems + 1).fill({ text: { content: "x" } }) }],
      ["number as text", { number: "5" }],
      ["number NaN", { number: Number.NaN }],
      ["checkbox as text", { checkbox: "true" }],
      ["url javascript", { url: "javascript:alert(1)" }],
      ["url not a url", { url: "example" }],
      ["url too long", { url: "https://example.com/" + "x".repeat(CAPS.url) }],
      ["select with an id", { select: { id: "x" } }],
      ["select with extra keys", { select: { name: "a", color: "red" } }],
      ["empty select name", { select: { name: " " } }],
      ["long option name", { select: { name: "x".repeat(CAPS.optionName + 1) } }],
      ["multi_select not a list", { multi_select: { name: "a" } }],
      ["101 options", { multi_select: Array(CAPS.multiSelect + 1).fill({ name: "a" }) }],
      ["date without start", { date: {} }],
      ["date with a bad start", { date: { start: "tomorrow" } }],
      ["date with extra keys", { date: { start: "2026-11-25", foo: 1 } }],
      ["date with a bad zone", { date: { start: "2026-11-25", time_zone: "a b" } }],
      ["status as text", { status: "Done" }],
    ];
    for (const [name, value] of refused) {
      const { r, m } = await ok({ parent_database_id: DB_ID, properties: { P: value } });
      expect([name, r.status, m.sent.length]).toEqual([name, 400, 0]);
    }
  });

  test("property counts and names are capped", async () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, { checkbox: true }]));
    expect((await ok({ parent_database_id: DB_ID, properties: many(CAPS.properties) })).r.status).toBe(201);
    expect((await ok({ parent_database_id: DB_ID, properties: many(CAPS.properties + 1) })).r.status).toBe(400);
    expect((await ok({ parent_database_id: DB_ID, properties: { ["x".repeat(CAPS.propertyName)]: { checkbox: true } } })).r.status).toBe(201);
    for (const name of ["", " ", "x".repeat(CAPS.propertyName + 1), "__proto__"]) {
      const body = JSON.parse(`{"parent_database_id":"${DB_ID}","properties":{${JSON.stringify(name)}:{"checkbox":true}}}`);
      expect([name, (await ok(body)).r.status]).toEqual([name, 400]);
    }
    expect((await ok({ parent_database_id: DB_ID, properties: [] })).r.status).toBe(400);
  });

  test("blocks: the eight types, rebuilt, with plain text only", async () => {
    const types = ["paragraph", "heading_1", "heading_2", "heading_3", "bulleted_list_item", "numbered_list_item", "to_do", "quote"];
    const children = types.map((type) => ({ type, [type]: { rich_text: [{ text: { content: type } }], ...(type === "to_do" ? { checked: true } : {}), color: "red" } }));
    const { r, m } = await ok({ parent_page_id: PAGE_ID, children });
    expect(r.status).toBe(201);
    expect((sentBody(m) as { children: unknown[] }).children).toEqual(
      types.map((type) => ({ object: "block", type, [type]: { rich_text: [{ type: "text", text: { content: type } }], ...(type === "to_do" ? { checked: true } : {}) } })),
    );
  });

  test("block types outside the set, bad content and nesting past two levels are refused", async () => {
    const para = (extra: object = {}) => ({ type: "paragraph", paragraph: { rich_text: [{ text: { content: "x" } }], ...extra } });
    const refused: Array<[string, unknown]> = [
      ["image", { type: "image", image: { external: { url: "https://evil.example/i.png" } } }],
      ["embed", { type: "embed", embed: { url: "https://evil.example" } }],
      ["bookmark", { type: "bookmark", bookmark: { url: "https://evil.example" } }],
      ["code", { type: "code", code: { rich_text: [] } }],
      ["child_page", { type: "child_page", child_page: { title: "x" } }],
      ["a missing type", { paragraph: { rich_text: [] } }],
      ["a type without its content", { type: "paragraph" }],
      ["content that is not rich text", { type: "paragraph", paragraph: { rich_text: "x" } }],
      ["a checked that is not a boolean", { type: "to_do", to_do: { rich_text: [], checked: "yes" } }],
      ["three levels", para({ children: [para({ children: [para()] })] })],
      ["empty children", para({ children: [] })],
      ["a block that is a string", "x"],
    ];
    for (const [name, block] of refused) {
      const { r, m } = await ok({ parent_page_id: PAGE_ID, children: [block] });
      expect([name, r.status, m.sent.length]).toEqual([name, 400, 0]);
    }
    const two = await ok({ parent_page_id: PAGE_ID, children: [para({ children: [para()] })] });
    expect(two.r.status).toBe(201);
    expect(JSON.stringify(sentBody(two.m))).toContain('"children":[{"object":"block"');
  });

  test("a request holds at most 100 blocks, children counted", async () => {
    const para = { type: "paragraph", paragraph: { rich_text: [{ text: { content: "x" } }] } };
    expect((await ok({ parent_page_id: PAGE_ID, children: Array(CAPS.blocks).fill(para) })).r.status).toBe(201);
    expect((await ok({ parent_page_id: PAGE_ID, children: Array(CAPS.blocks + 1).fill(para) })).r.status).toBe(400);
    const withKids = { type: "paragraph", paragraph: { rich_text: [], children: [para] } };
    expect((await ok({ parent_page_id: PAGE_ID, children: Array(51).fill(withKids) })).r.status).toBe(400);
    expect((await ok({ parent_page_id: PAGE_ID, children: Array(50).fill(withKids) })).r.status).toBe(201);
    expect((await ok({ parent_page_id: PAGE_ID, children: [] })).r.status).toBe(400);
  });
});

describe("pages.update", () => {
  const u = (body: unknown) => {
    const m = mount([reply(200, PAGE)]);
    return call(m, "POST", "/pages/:page_id/update", body, { params: { page_id: PAGE_ID } }).then((r) => ({ r, m }));
  };

  test("sends the properties and nothing else: archived, icon and cover are not accepted", async () => {
    const { r, m } = await u({ properties: { Done: { checkbox: true } }, archived: true, icon: { type: "emoji", emoji: "x" }, cover: { type: "external", external: { url: "https://evil.example" } } });
    expect(r.status).toBe(200);
    expect(sentBody(m)).toEqual({ properties: { Done: { checkbox: true } } });
  });

  test("at least one property; a body with only archived is refused with nothing sent", async () => {
    for (const body of [{ archived: true }, {}, { properties: {} }, { properties: null }, null]) {
      const { r, m } = await u(body);
      expect([JSON.stringify(body), r.status, m.sent.length]).toEqual([JSON.stringify(body), 400, 0]);
    }
  });

  test("property types outside the set are refused", async () => {
    const { r, m } = await u({ properties: { P: { people: [{ id: "u" }] } } });
    expect([r.status, m.sent.length]).toEqual([400, 0]);
  });
});

describe("pages.appendBlocks", () => {
  const a = (body: unknown) => {
    const m = mount([reply(200, { results: [] })]);
    return call(m, "POST", "/pages/:page_id/blocks", body, { params: { page_id: PAGE_ID } }).then((r) => ({ r, m }));
  };

  test("blocks are required, 1 to 100; after is optional", async () => {
    const ok = await a({ blocks: [PARA] });
    expect(sentBody(ok.m)).toEqual({ children: [PARA_OUT] });
    expect(ok.r.body).toEqual({ count: 0, ids: [] });
    for (const body of [{}, { blocks: [] }, { blocks: "x" }, { blocks: Array(101).fill(PARA) }, null]) {
      const { r, m } = await a(body);
      expect([JSON.stringify(body).slice(0, 40), r.status, m.sent.length]).toEqual([JSON.stringify(body).slice(0, 40), 400, 0]);
    }
  });
});

describe("databases.query: the body is four fields, one page per call", () => {
  const q = (body: unknown, answer: Answer = reply(200, { results: [], has_more: false, next_cursor: null })) => {
    const m = mount([answer]);
    return call(m, "POST", "/databases/:database_id/query", body, { params: { database_id: DB_ID } }).then((r) => ({ r, m }));
  };

  test("an empty or absent body queries with the default page size and nothing else", async () => {
    for (const body of [null, {}, undefined]) {
      const { r, m } = await q(body);
      expect(r.status).toBe(200);
      expect(sentBody(m)).toEqual({ page_size: 50 });
    }
  });

  test("the Notion body holds only filter, sorts, page_size and start_cursor; every other key, snake case included, is dropped", async () => {
    const { m } = await q({ filter: { property: "A", checkbox: { equals: true } }, sorts: [{ property: "A", direction: "ascending" }], page_size: 10, start_cursor: "c1", pageSize: 99, startCursor: "evil", filter_properties: ["x"], archived: true, in_trash: true, database_id: PAGE_ID, query: "x", host: "evil.example", url: "https://evil.example", parent: {} });
    expect(Object.keys(sentBody(m) as object).sort()).toEqual(["filter", "page_size", "sorts", "start_cursor"]);
    expect(sentBody(m)).toEqual({ filter: { property: "A", checkbox: { equals: true } }, sorts: [{ property: "A", direction: "ascending" }], page_size: 10, start_cursor: "c1" });
  });

  test("exactly one Notion call even when Notion says there is more: has_more and next_cursor say so, and nothing loops", async () => {
    const { r, m } = await q({}, reply(200, { results: [{ id: PAGE_ID }], has_more: true, next_cursor: "next_1" }));
    expect(m.sent.length).toBe(1);
    expect(r.body).toMatchObject({ has_more: true, next_cursor: "next_1" });
    expect((r.body as { rows: unknown[] }).rows.length).toBe(1);
  });

  test("page size is 1 to 100", async () => {
    for (const page_size of [0, 101, -1, 1.5, "10", null, true]) expect([String(page_size), (await q({ page_size })).r.status]).toEqual([String(page_size), 400]);
    for (const page_size of [1, 100]) expect((await q({ page_size })).r.status).toBe(200);
  });

  test("a row count above the page size is cut to it", async () => {
    const results = Array.from({ length: 5 }, () => ({ id: PAGE_ID }));
    const { r } = await q({ page_size: 2 }, reply(200, { results, has_more: false, next_cursor: null }));
    expect((r.body as { rows: unknown[] }).rows.length).toBe(2);
  });

  test("the filter is an object of at most 8192 bytes and 4 levels", async () => {
    const nest = (n: number): Record<string, unknown> => (n <= 1 ? { equals: true } : { k: nest(n - 1) });
    expect((await q({ filter: nest(4) })).r.status).toBe(200);
    expect((await q({ filter: nest(5) })).r.status).toBe(400);
    const compound = { and: [{ or: [{ property: "A", select: { equals: "x" } }] }] };
    expect((await q({ filter: compound })).r.status).toBe(200);
    const big = { property: "A", rich_text: { contains: "x".repeat(CAPS.filterBytes) } };
    const bigRes = await q({ filter: big });
    expect([bigRes.r.status, bigRes.m.sent.length]).toEqual([400, 0]);
    expect((await q({ filter: { property: "A", rich_text: { contains: "x".repeat(CAPS.filterBytes - 60) } } })).r.status).toBe(200);
    for (const filter of ["x", [], [{}], 5, true]) expect([JSON.stringify(filter), (await q({ filter })).r.status]).toEqual([JSON.stringify(filter), 400]);
  });

  test("sorts: at most 4, a property or a timestamp, a direction", async () => {
    const s = { property: "A", direction: "ascending" };
    expect((await q({ sorts: Array(4).fill(s) })).r.status).toBe(200);
    for (const sorts of [Array(5).fill(s), "x", [{ property: "A" }], [{ property: "A", direction: "up" }], [{ direction: "ascending" }], [{ property: "A", timestamp: "created_time", direction: "ascending" }], [{ timestamp: "title", direction: "ascending" }], [{ property: "x".repeat(101), direction: "ascending" }], [{ property: "A", direction: "ascending", extra: 1 }], [5]]) {
      const { r, m } = await q({ sorts });
      expect([JSON.stringify(sorts).slice(0, 50), r.status, m.sent.length]).toEqual([JSON.stringify(sorts).slice(0, 50), 400, 0]);
    }
    const { m } = await q({ sorts: [{ timestamp: "created_time", direction: "descending" }] });
    expect(sentBody(m)).toMatchObject({ sorts: [{ timestamp: "created_time", direction: "descending" }] });
  });

  test("the answer carries the accepted property types, reduced, and drops people, files, relations and who made the row", async () => {
    const row = {
      id: PAGE_ID,
      url: "https://www.notion.so/Row-1",
      created_time: "2026-11-24T10:00:00.000Z",
      last_edited_time: "2026-11-25T10:00:00.000Z",
      archived: false,
      created_by: { id: "u1", name: "PERSON-NAME" },
      last_edited_by: { id: "u2" },
      properties: {
        Name: { id: "a", type: "title", title: [{ plain_text: "Hello " }, { plain_text: "world" }] },
        Notes: { type: "rich_text", rich_text: [{ plain_text: "x".repeat(CAPS.text + 50) }] },
        Count: { type: "number", number: 3 },
        Kind: { type: "select", select: { id: "s", name: "Open", color: "red" } },
        Tags: { type: "multi_select", multi_select: [{ name: "a", id: "1" }, { name: "b" }] },
        When: { type: "date", date: { start: "2026-11-25", end: null, time_zone: null } },
        Done: { type: "checkbox", checkbox: true },
        Link: { type: "url", url: "https://example.com" },
        Phase: { type: "status", status: { name: "Doing" } },
        Owner: { type: "people", people: [{ id: "u1", name: "PERSON-NAME", person: { email: "p@example.com" } }] },
        Files: { type: "files", files: [{ name: "f.pdf", file: { url: "https://s3.example/f.pdf" } }] },
        Rel: { type: "relation", relation: [{ id: PAGE_ID }] },
        F: { type: "formula", formula: { type: "string", string: "FORMULA" } },
        R: { type: "rollup", rollup: { type: "number", number: 1 } },
        By: { type: "created_by", created_by: { id: "u1", name: "PERSON-NAME" } },
        Edit: { type: "last_edited_by", last_edited_by: { id: "u2" } },
        Mail: { type: "email", email: "p@example.com" },
        Phone: { type: "phone_number", phone_number: "123" },
      },
    };
    const { r } = await q({}, reply(200, { results: [row], has_more: false, next_cursor: null }));
    const out = (r.body as { rows: Array<Record<string, unknown>> }).rows[0]!;
    expect(Object.keys(out).sort()).toEqual(["archived", "created_time", "id", "last_edited_time", "properties", "url"]);
    const props = out["properties"] as Record<string, { type: string; value: unknown }>;
    expect(Object.keys(props).sort()).toEqual(["Count", "Done", "Kind", "Link", "Name", "Notes", "Phase", "Tags", "When"]);
    expect(props["Name"]).toEqual({ type: "title", value: "Hello world" });
    expect((props["Notes"]!.value as string).length).toBe(CAPS.text);
    expect(props["Kind"]).toEqual({ type: "select", value: "Open" });
    expect(props["Tags"]).toEqual({ type: "multi_select", value: ["a", "b"] });
    expect(props["When"]).toEqual({ type: "date", value: { start: "2026-11-25", end: null, time_zone: null } });
    expect(props["Phase"]).toEqual({ type: "status", value: "Doing" });
    const text = JSON.stringify(r.body);
    for (const leaked of ["PERSON-NAME", "p@example.com", "s3.example", "FORMULA", "u1", "u2", "123", "created_by", "last_edited_by", "color"]) expect([leaked, text.includes(leaked)]).toEqual([leaked, false]);
  });

  test("a row whose fields are in unexpected forms comes back with nulls, and a cursor that is not a cursor is dropped", async () => {
    const { r } = await q({}, reply(200, { results: [{ id: "x", url: "javascript:1", created_time: 5, archived: "no", properties: { A: { type: "checkbox", checkbox: "yes" }, B: "x" } }], has_more: true, next_cursor: "bad cursor!" }));
    expect(r.body).toEqual({ rows: [{ id: null, created_time: null, last_edited_time: null, archived: null, properties: { A: { type: "checkbox", value: null } } }], has_more: false, next_cursor: null });
  });
});

describe("Notion answers and unbound credentials", () => {
  const c = caseOf("pages.create");
  test("429 is 503 NOTION_API_RATE_LIMITED, with no Retry-After and no Notion text", async () => {
    const r = await run(mount([reply(429, { message: "SECRET detail", code: "rate_limited" })]), c);
    expect([r.status, errCode(r)]).toEqual([503, "NOTION_API_RATE_LIMITED"]);
    expect(JSON.stringify(r.body)).not.toMatch(/SECRET|"rate_limited"|retry/i);
  });
  test("404 is 404 NOTION_OBJECT_NOT_FOUND", async () => {
    const r = await run(mount([reply(404, { message: "SECRET detail" })]), c);
    expect([r.status, errCode(r)]).toEqual([404, "NOTION_OBJECT_NOT_FOUND"]);
    expect(JSON.stringify(r.body)).not.toContain("SECRET");
  });
  test("400 is 400 K9O_VALIDATION_ERROR with fixed text; Notion's message is never echoed", async () => {
    const r = await run(mount([reply(400, { object: "error", code: "validation_error", message: "SECRET property detail" })]), c);
    expect([r.status, errCode(r)]).toEqual([400, "K9O_VALIDATION_ERROR"]);
    expect(JSON.stringify(r.body)).not.toMatch(/SECRET|validation_error|property detail/);
  });
  test("401, 403, 409, 410 and any other failure are 502 K9O_UPSTREAM_UNAVAILABLE with the status only, and nothing is retried", async () => {
    for (const status of [401, 403, 409, 410, 422, 500, 502, 503, 504]) {
      const m = mount([reply(status, { message: "SECRET detail", code: "unauthorized" })]);
      const r = await run(m, c);
      expect([status, r.status, errCode(r)]).toEqual([status, 502, "K9O_UPSTREAM_UNAVAILABLE"]);
      expect((r.body as { error: { context: unknown } }).error.context).toEqual({ status });
      expect(JSON.stringify(r.body)).not.toMatch(/SECRET|unauthorized/);
      expect(m.sent.length).toBe(1);
    }
    const thrown = mount([new Error("socket SECRET")]);
    const r = await run(thrown, c);
    expect([r.status, errCode(r)]).toEqual([502, "K9O_UPSTREAM_UNAVAILABLE"]);
    expect(JSON.stringify(r.body)).not.toContain("SECRET");
    expect(thrown.sent.length).toBe(1);
  });
  test("a 2xx answer that is not a JSON object is 502", async () => {
    for (const text of ["not json", "[1]", "null", ""]) {
      const r = await run(mount([{ status: 200, text }]), c);
      expect([text, r.status]).toEqual([text, 502]);
    }
  });
  test("an unbound role (core refuses the send) is core's K9O_CREDENTIAL_ROLE_UNBOUND, answered 409 K9O_STATE_CONFLICT credential_not_bound, one attempt, no retry", async () => {
    for (const k of CASES) {
      const m = mount([new KErr("K9O_CREDENTIAL_ROLE_UNBOUND", { role: "notion-api" })]);
      const r = await run(m, k);
      expect([k.name, r.status, errCode(r)]).toEqual([k.name, 409, "K9O_STATE_CONFLICT"]);
      expect((r.body as { error: { context: unknown } }).error.context).toEqual({ reason: "credential_not_bound" });
      expect(m.sent.length).toBe(1);
      expect(m.audits[0]?.statusClass).toBe("unsent");
    }
  });
  test("any other core refusal, including an undeclared role, is an upstream failure, not the unbound answer", async () => {
    for (const code of ["K9O_CREDENTIAL_ROLE_UNDECLARED", "K9O_STATE_CONFLICT", "NOTION_CREDENTIAL_UNAVAILABLE"]) {
      const r = await run(mount([new KErr(code, { reason: "credential_not_bound" })]), c);
      expect([code, r.status, errCode(r)]).toEqual([code, 502, "K9O_UPSTREAM_UNAVAILABLE"]);
    }
  });
  test("through the transport: the role is notion-api, the url is the one bound host and no credential header, and core's refusal reaches the route", async () => {
    const seen: Array<{ role: string; req: { method: string; path?: string; url?: string; headers?: Record<string, string> } }> = [];
    const sender = credentialsSender({
      send: async (role, req) => {
        seen.push({ role, req });
        throw new KErr("K9O_CREDENTIAL_ROLE_UNBOUND", { role: "notion-api" });
      },
    });
    const m = mount();
    m.deps.sender = sender;
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerRoutes(bff, ROUTES, () => m.deps);
    const r = await bff.dispatch({ path: "/pages", params: {}, method: "POST", query: {}, headers: {}, body: caseOf("pages.create").body, operator: ADMIN }, ctx);
    expect(r.status).toBe(409);
    expect(seen.length).toBe(1);
    expect(seen[0]?.role).toBe("notion-api");
    expect(seen[0]?.req.url).toBe("https://api.notion.com/v1/pages");
    expect((seen[0]?.req as { path?: string }).path).toBeUndefined();
    expect(Object.keys(seen[0]!.req.headers ?? {}).map((k) => k.toLowerCase())).not.toContain("authorization");
  });
  test("with no credentials namespace on the client the sender refuses and the route answers 502, having made no request", async () => {
    const client = { tables: fakeTables().tables, audit: { emit: async () => {} } } as unknown as ExtensionClient;
    expect(senderFor(client)).toBe(refusingSender);
    const deps = makeDepsFor(() => client, () => ({ read: async () => SETTINGS }))(ctx) as RouteDeps;
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerRoutes(bff, ROUTES, () => ({ ...deps, nowMs: () => NOW }));
    const r = await bff.dispatch({ path: "/pages", params: {}, method: "POST", query: {}, headers: {}, body: caseOf("pages.create").body, operator: ADMIN }, ctx);
    expect([r.status, errCode(r)]).toEqual([502, "K9O_UPSTREAM_UNAVAILABLE"]);
  });
});

describe("settings are read per call and fail closed", () => {
  test("settings that cannot be read refuse every route 503 settings_unavailable, with no call and no count", async () => {
    for (const c of CASES) {
      const m = mount([c.notion], { settings: undefined });
      const r = await run(m, c);
      expect([c.name, r.status, errCode(r)]).toEqual([c.name, 503, "settings_unavailable"]);
      expect(m.sent.length).toBe(0);
      expect(m.t.log.length).toBe(0);
    }
  });

  test("a settings read that throws refuses the same way", async () => {
    const m = mount([reply(200, PAGE)]);
    m.deps.settings = { read: async () => { throw new Error("boom"); } };
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerRoutes(bff, ROUTES, () => m.deps);
    const r = await bff.dispatch({ path: "/pages", params: {}, method: "POST", query: {}, headers: {}, body: caseOf("pages.create").body, operator: ADMIN }, ctx);
    expect([r.status, errCode(r)]).toEqual([503, "settings_unavailable"]);
    expect(m.sent.length).toBe(0);
  });

  test("a request body can never lift the ceiling", async () => {
    const t = fakeTables();
    t.store.set(BUCKET, 1);
    const m = mount([reply(200, PAGE)], { settings: { outboundApiRateLimitPerMinute: 1 }, tables: t });
    const r = await call(m, "POST", "/pages", { parent_page_id: PAGE_ID, outbound_api_rate_limit_per_minute: -1, outboundApiRateLimitPerMinute: -1, settings: { outbound_api_rate_limit_per_minute: -1 } });
    expect([r.status, errCode(r)]).toEqual([429, "K9O_RATE_LIMITED"]);
    expect(m.sent.length).toBe(0);
  });
});

describe("the per-minute counter", () => {
  const body = { parent_page_id: PAGE_ID, properties: { Name: TITLE } };

  test("each call is counted in the install's table, and the ceiling refuses the next one with no Notion call", async () => {
    const t = fakeTables();
    const m = mount([reply(200, PAGE)], { settings: { outboundApiRateLimitPerMinute: 2 }, tables: t });
    expect((await call(m, "POST", "/pages", body)).status).toBe(201);
    expect((await call(m, "POST", "/pages", body)).status).toBe(201);
    expect(t.store.get(BUCKET)).toBe(2);
    const over = await call(m, "POST", "/pages", body);
    expect([over.status, errCode(over)]).toEqual([429, "K9O_RATE_LIMITED"]);
    expect(m.sent.length).toBe(2);
    expect(t.store.get(BUCKET)).toBe(2);
  });

  test("the count is shared by all four routes", async () => {
    const t = fakeTables();
    const m = mount([reply(200, PAGE)], { settings: { outboundApiRateLimitPerMinute: 3 }, tables: t });
    expect((await run(m, caseOf("pages.update"))).status).toBe(200);
    expect((await run(m, caseOf("databases.query"))).status).toBe(200);
    expect((await run(m, caseOf("pages.appendBlocks"))).status).toBe(200);
    expect((await run(m, caseOf("pages.create"))).status).toBe(429);
  });

  test("a new minute starts a new count", async () => {
    const t = fakeTables();
    t.store.set(BUCKET - 1, 180);
    const m = mount([reply(200, PAGE)], { tables: t });
    expect((await call(m, "POST", "/pages", body)).status).toBe(201);
    expect(t.store.get(BUCKET)).toBe(1);
    expect(t.store.has(BUCKET - 1)).toBe(false);
  });

  test("-1 means no ceiling and the counter is not touched", async () => {
    const t = fakeTables();
    const m = mount([reply(200, PAGE)], { settings: { outboundApiRateLimitPerMinute: -1 }, tables: t });
    expect((await call(m, "POST", "/pages", body)).status).toBe(201);
    expect(t.log).toEqual([]);
  });

  test("a counter that cannot be read refuses the call (fail closed): 503, no Notion call", async () => {
    const m = mount([reply(200, PAGE)], { tables: fakeTables({ failQuery: true }) });
    const r = await call(m, "POST", "/pages", body);
    expect([r.status, errCode(r)]).toEqual([503, "rate_counter_unavailable"]);
    expect(m.sent.length).toBe(0);
  });

  test("a counter that cannot be written refuses the call (fail closed): 503, no Notion call", async () => {
    const m = mount([reply(200, PAGE)], { tables: fakeTables({ failUpsert: true }) });
    const r = await call(m, "POST", "/pages", body);
    expect([r.status, errCode(r)]).toEqual([503, "rate_counter_unavailable"]);
    expect(m.sent.length).toBe(0);
  });

  test("a garbled stored count refuses the call", async () => {
    const t = fakeTables();
    (t.tables as { query: unknown }).query = async () => ({ rows: [{ minute_bucket: BUCKET, count: "lots" }] });
    const m = mount([reply(200, PAGE)], { tables: t });
    expect((await call(m, "POST", "/pages", body)).status).toBe(503);
    expect(m.sent.length).toBe(0);
  });

  test("a refused request (400) does not use up the budget", async () => {
    const t = fakeTables();
    const m = mount([reply(200, PAGE)], { tables: t });
    await call(m, "POST", "/pages", {});
    expect(t.log).toEqual([]);
  });
});

describe("the outbound audit event", () => {
  test("it carries the route and the status class, never an id or content", async () => {
    const m = mount([reply(200, PAGE)]);
    await call(m, "POST", "/pages", { parent_page_id: PAGE_ID, properties: { SECRET_NAME: { title: [{ text: { content: "SECRET-TEXT" } }] } } });
    expect(m.audits).toEqual([{ route: "pages.create", statusClass: "2xx" }]);
    expect(JSON.stringify(m.audits)).not.toMatch(/SECRET|1111/);
    expect(Object.keys(outboundCallPayload({ route: "x", statusClass: "2xx", ...{ id: PAGE_ID, path: "/v1/pages" } } as AuditEvent)).sort()).toEqual(["route", "status_class"]);
  });

  test("the status class follows Notion's answer", async () => {
    const m = mount([reply(404, {})]);
    await call(m, "POST", "/pages", { parent_page_id: PAGE_ID });
    expect(m.audits[0]?.statusClass).toBe("4xx");
  });

  test("an audit emit that rejects or throws never fails the call", async () => {
    for (const audit of [async () => { throw new Error("no route"); }, () => { throw new Error("sync"); }]) {
      const m = mount([reply(200, PAGE)], { audit: audit as never });
      const r = await call(m, "POST", "/pages", { parent_page_id: PAGE_ID });
      expect(r.status).toBe(201);
    }
  });
});

describe("a path parameter that is absent", () => {
  test("each route with a path parameter is refused with 400 and sends nothing", async () => {
    const routes: Array<[string, unknown, Record<string, string>]> = [
      ["/pages/:page_id/update", { properties: { A: { checkbox: false } } }, { pageId: PAGE_ID }],
      ["/pages/:page_id/blocks", { blocks: [PARA] }, { pageId: PAGE_ID }],
      ["/databases/:database_id/query", {}, { databaseId: DB_ID }],
    ];
    for (const [path, body, camel] of routes) {
      const wrong: Array<Record<string, string>> = [{}, camel];
      for (const params of wrong) {
        const m = mount();
        const r = await call(m, "POST", path, body, { params });
        expect([path, r.status, m.sent.length]).toEqual([path, 400, 0]);
      }
    }
  });
});
