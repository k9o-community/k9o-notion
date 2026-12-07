/**
 * k9o-notion: the outbound routes. Each makes one Notion call through the platform's egress (`credentials.send` on the
 * `notion-api` role) and answers a closed set of fields. All are `operator-jwt` and `PROJECT_ADMIN`; the manifest declares
 * them and test/routes.test.ts pins the declared list, openapi.yaml and this table to one another.
 *
 *   POST /pages                      POST /pages/:page_id/update       POST /pages/:page_id/blocks
 *   POST /databases/:database_id/query
 *
 * What a request can and cannot do:
 *   - the page, block and database ids come from the path and must match the Notion id pattern: a dot segment, a slash or a
 *     query cannot match; the Notion path is built here from encoded ids, never taken whole from the request;
 *   - the Notion body is built only from the fields each route lists, within the caps in src/outbound.ts; every other body
 *     field is ignored, including `host`, `url`, `icon`, `cover`, `archived` and a field named like an install setting;
 *   - the database query sends `filter`, `sorts`, `page_size` and `start_cursor` and nothing else, reads exactly one page
 *     per call, and nothing here polls or schedules;
 *   - a setting that cannot be read refuses the call; the per-minute ceiling is counted in `notion_rate_counters`, and a
 *     counter that cannot be read or written refuses the call. No call is made on any refusal.
 *
 * The audit event after each call carries the route name and the status class, never an id or content, and its failure
 * never changes the answer.
 */
import type { BffNamespace, BffRequest, BffResponse, DispatchContext } from "@k9o/extension-runtime";
import {
  answer, blocksOf, cursorOf, filterOf, notionId, pageSizeOf, propertiesOf, sortsOf,
  type Parsed,
} from "./outbound.ts";
import type { SettingsReader } from "./settings.ts";
import type { AuthenticatedSender } from "./transport.ts";
import { callNotion, enc, isObj, type RouteError } from "./vendor.ts";

export type RateTables = {
  query(table: string, filter?: Record<string, unknown>, opts?: { limit?: number }): Promise<{ rows: Array<Record<string, unknown>> }>;
  upsert(table: string, row: Record<string, unknown>, opts?: { conflictTarget?: string[] }): Promise<{ rowCount: number }>;
  delete?(table: string, filter: Record<string, unknown>): Promise<unknown>;
};

export type AuditEvent = { route: string; statusClass: string };

export type RouteDeps = {
  sender: AuthenticatedSender;
  tables: RateTables;
  settings: SettingsReader;
  nowMs?: () => number;
  /** Best effort: a rejection is swallowed. */
  audit?: (event: AuditEvent) => Promise<void>;
};
export type DepsFor = (ctx: DispatchContext) => RouteDeps | Promise<RouteDeps>;

export type Route = {
  method: "GET" | "POST";
  /** The declared path template, exactly as in the manifest. */
  path: string;
  run: (req: BffRequest, deps: RouteDeps) => Promise<BffResponse>;
};

/** The verified roles that may use these routes. The manifest says PROJECT_ADMIN and the host enforces it; the handler checks again and fails closed. */
export const ADMIN_ROLES: ReadonlySet<string> = new Set(["PROJECT_ADMIN", "ORG_ADMIN", "ORG_OWNER"]);
/** An operator's POST to the BFF carries at most 1 MiB. */
export const OPERATOR_BFF_MAX_BYTES = 1024 * 1024;

export const RATE_TABLE = "notion_rate_counters";

function failure(e: RouteError): BffResponse {
  return { status: e.status, body: { error: { code: e.code, message: e.message, ...(e.context !== undefined ? { context: e.context } : {}) } } };
}
const refuse = (status: number, code: string, message: string, context?: Record<string, unknown>): BffResponse => failure({ status, code, message, ...(context !== undefined ? { context } : {}) });

type Call = { method: "POST" | "PATCH"; path: string; body: Record<string, unknown> };
type Plan = { call: Call; answer: (json: Record<string, unknown>) => unknown; okStatus: number };
type Spec = { name: string; plan: (req: BffRequest) => Parsed<Plan> };

/** The first failed parse out of a list, or ok. */
function firstFailure(...ps: Array<Parsed<unknown>>): { ok: true } | Extract<Parsed<never>, { ok: false }> {
  for (const p of ps) if (!p.ok) return p;
  return { ok: true };
}

/** One more call in this minute, or the refusal. A counter that cannot be read or written refuses (fail closed). */
async function countCall(deps: RouteDeps, limit: number): Promise<BffResponse | undefined> {
  if (limit === -1) return undefined;
  const bucket = Math.floor((deps.nowMs ?? Date.now)() / 60_000);
  try {
    const { rows } = await deps.tables.query(RATE_TABLE, { minute_bucket: bucket }, { limit: 1 });
    const row = rows.find((r) => Number(r["minute_bucket"]) === bucket);
    const used = row === undefined ? 0 : Number(row["count"]);
    if (!Number.isInteger(used) || used < 0) return refuse(503, "rate_counter_unavailable", "The call counter could not be read. Nothing was sent.");
    if (used >= limit) return refuse(429, "K9O_RATE_LIMITED", "This install's per-minute limit for Notion calls is reached. Nothing was sent.");
    await deps.tables.upsert(RATE_TABLE, { minute_bucket: bucket, count: used + 1 }, { conflictTarget: ["minute_bucket"] });
  } catch {
    return refuse(503, "rate_counter_unavailable", "The call counter could not be read or written. Nothing was sent.");
  }
  // Housekeeping only: the minute before this one is no longer needed. A failure here changes nothing.
  try {
    await deps.tables.delete?.(RATE_TABLE, { minute_bucket: bucket - 1 });
  } catch {
    // ignored
  }
  return undefined;
}

async function runOutbound(spec: Spec, req: BffRequest, deps: RouteDeps): Promise<BffResponse> {
  const settings = await deps.settings.read().catch(() => undefined);
  if (settings === undefined) return refuse(503, "settings_unavailable", "The install settings could not be read. Nothing was sent.");

  const planned = spec.plan(req);
  if (!planned.ok) return refuse(400, planned.code, planned.message);
  const plan = planned.value;

  const limited = await countCall(deps, settings.outboundApiRateLimitPerMinute);
  if (limited !== undefined) return limited;

  const result = await callNotion(deps.sender, plan.call.method, plan.call.path, plan.call.body);
  try {
    await deps.audit?.({ route: spec.name, statusClass: result.statusClass });
  } catch {
    // Best effort: the audit's failure never fails the call.
  }
  if (!result.ok) return failure(result.error);
  return { status: plan.okStatus, body: plan.answer(result.json) };
}

const bodyOf = (req: BffRequest): Parsed<Record<string, unknown>> =>
  isObj(req.body) ? { ok: true, value: req.body } : { ok: false, code: "INVALID_REQUEST_BODY", message: "a JSON object body is required" };

/** A page create takes exactly one parent: a database or a page. */
function parentOf(b: Record<string, unknown>): Parsed<Record<string, unknown>> {
  const hasDb = b["parent_database_id"] !== undefined;
  const hasPage = b["parent_page_id"] !== undefined;
  if (hasDb === hasPage) return { ok: false, code: "INVALID_REQUEST_BODY", message: "name exactly one of parent_database_id and parent_page_id" };
  if (hasDb) {
    const id = notionId(b["parent_database_id"], "parent_database_id");
    return id.ok ? { ok: true, value: { type: "database_id", database_id: id.value } } : id;
  }
  const id = notionId(b["parent_page_id"], "parent_page_id");
  return id.ok ? { ok: true, value: { type: "page_id", page_id: id.value } } : id;
}

const SPECS: ReadonlyArray<{ method: "GET" | "POST"; path: string; spec: Spec }> = [
  {
    method: "POST",
    path: "/pages",
    spec: {
      name: "pages.create",
      plan: (req) => {
        const b = bodyOf(req);
        if (!b.ok) return b;
        const parent = parentOf(b.value);
        const properties = b.value["properties"] === undefined ? ({ ok: true, value: undefined } as Parsed<undefined>) : propertiesOf(b.value["properties"], 0);
        const children = b.value["children"] === undefined ? ({ ok: true, value: undefined } as Parsed<undefined>) : blocksOf(b.value["children"], 1);
        const bad = firstFailure(parent, properties, children);
        if (!bad.ok) return bad;
        return {
          ok: true,
          value: {
            okStatus: 201,
            answer: (j) => answer.created(j),
            call: {
              method: "POST",
              path: "/pages",
              body: {
                parent: (parent as { value: unknown }).value,
                ...(properties.ok && properties.value !== undefined ? { properties: properties.value } : {}),
                ...(children.ok && children.value !== undefined ? { children: children.value } : {}),
              },
            },
          },
        };
      },
    },
  },
  {
    method: "POST",
    path: "/pages/:page_id/update",
    spec: {
      name: "pages.update",
      plan: (req) => {
        const id = notionId(req.params["page_id"], "the page id");
        if (!id.ok) return id;
        const b = bodyOf(req);
        if (!b.ok) return b;
        const properties = propertiesOf(b.value["properties"], 1);
        if (!properties.ok) return properties;
        return { ok: true, value: { okStatus: 200, answer: (j) => answer.updated(j), call: { method: "PATCH", path: `/pages/${enc(id.value)}`, body: { properties: properties.value } } } };
      },
    },
  },
  {
    method: "POST",
    path: "/pages/:page_id/blocks",
    spec: {
      name: "pages.appendBlocks",
      plan: (req) => {
        const id = notionId(req.params["page_id"], "the page id");
        if (!id.ok) return id;
        const b = bodyOf(req);
        if (!b.ok) return b;
        const blocks = blocksOf(b.value["blocks"], 1);
        if (!blocks.ok) return blocks;
        let after: string | undefined;
        if (b.value["after"] !== undefined) {
          const a = notionId(b.value["after"], "after");
          if (!a.ok) return a;
          after = a.value;
        }
        return {
          ok: true,
          value: { okStatus: 200, answer: (j) => answer.appended(j), call: { method: "PATCH", path: `/blocks/${enc(id.value)}/children`, body: { children: blocks.value, ...(after !== undefined ? { after } : {}) } } },
        };
      },
    },
  },
  {
    method: "POST",
    path: "/databases/:database_id/query",
    spec: {
      name: "databases.query",
      plan: (req) => {
        const id = notionId(req.params["database_id"], "the database id");
        if (!id.ok) return id;
        // An absent or null body is an empty query; a body that is not an object is refused.
        const b: Parsed<Record<string, unknown>> = req.body === null || req.body === undefined ? { ok: true, value: {} } : bodyOf(req);
        if (!b.ok) return b;
        const filter = filterOf(b.value["filter"]);
        const sorts = sortsOf(b.value["sorts"]);
        const pageSize = pageSizeOf(b.value["page_size"]);
        const cursor = cursorOf(b.value["start_cursor"]);
        const bad = firstFailure(filter, sorts, pageSize, cursor);
        if (!bad.ok) return bad;
        const size = (pageSize as { value: number }).value;
        // The body is these four fields and nothing else; one page, exactly.
        const body: Record<string, unknown> = {
          ...((filter as { value?: unknown }).value !== undefined ? { filter: (filter as { value: unknown }).value } : {}),
          ...((sorts as { value?: unknown }).value !== undefined ? { sorts: (sorts as { value: unknown }).value } : {}),
          page_size: size,
          ...((cursor as { value?: unknown }).value !== undefined ? { start_cursor: (cursor as { value: unknown }).value } : {}),
        };
        return { ok: true, value: { okStatus: 200, answer: (j) => answer.queried(j, size), call: { method: "POST", path: `/databases/${enc(id.value)}/query`, body } } };
      },
    },
  },
];

export const ROUTES: readonly Route[] = SPECS.map(({ method, path, spec }) => ({ method, path, run: (req, deps) => runOutbound(spec, req, deps) }));

/**
 * One handler per path (`k9o.bff` keys by path only) that switches on the method. Every route first needs a verified operator
 * with an admin role: the host enforces the manifest's `min_role`, and this checks the verified roles again and fails closed.
 */
export function registerRoutes(bff: BffNamespace, routes: readonly Route[], depsFor: DepsFor): void {
  const byPath = new Map<string, Map<string, Route>>();
  for (const r of routes) {
    const m = byPath.get(r.path) ?? new Map<string, Route>();
    m.set(r.method, r);
    byPath.set(r.path, m);
  }
  for (const [path, methods] of byPath) {
    bff.handle(path, async (req, ctx): Promise<BffResponse> => {
      const route = methods.get(req.method.toUpperCase());
      if (route === undefined) return refuse(405, "METHOD_NOT_ALLOWED", `${req.method} is not served on ${path}`);
      if (req.operator === undefined) return refuse(401, "OPERATOR_REQUIRED", "this route needs a signed-in operator");
      if (!req.operator.roles.some((r) => ADMIN_ROLES.has(r))) return refuse(403, "FORBIDDEN", "this route needs the project role PROJECT_ADMIN");
      if (route.method === "POST" && req.body !== null && req.body !== undefined && Buffer.byteLength(JSON.stringify(req.body), "utf8") > OPERATOR_BFF_MAX_BYTES) {
        return refuse(413, "REQUEST_TOO_LARGE", "the request body is over the 1 MiB limit for a request to this route");
      }
      try {
        return await route.run(req, await depsFor(ctx));
      } catch {
        // Never echo what was thrown: it could hold a body.
        return refuse(500, "INTERNAL_ERROR", "the request could not be completed");
      }
    });
  }
}
