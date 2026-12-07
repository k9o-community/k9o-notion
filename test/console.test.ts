/**
 * Console page tests. Bun has no DOM here, so these cover the route map and selection helpers, the route string the
 * Console sends, the host bridge, and what the page renders for no selection.
 */

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
// @ts-expect-error react-dom/server ships no types here (only used by this test)
import { renderToStaticMarkup } from "react-dom/server";
import { CONSOLE_ROUTES_MAP, SyncStateDashboard, _fmtEpoch, _isNoSync, _needsSelection, resolveRoute } from "../src/console.tsx";
import { createHost, applyTheme, ApiError } from "../src/ui/host.ts";
import { manifest } from "../manifest.ts";

describe("CONSOLE_ROUTES_MAP", () => {
  test("serves only the sync state page; the Console owns install", () => {
    expect(Object.keys(CONSOLE_ROUTES_MAP)).toEqual(["/extensions-admin/notion/workspaces/:workspace_id/state"]);
    expect("/extensions-admin/notion/install" in CONSOLE_ROUTES_MAP).toBe(false);
    expect(CONSOLE_ROUTES_MAP["/extensions-admin/notion/workspaces/:workspace_id/state"]).toBe(SyncStateDashboard);
  });
  test("matches manifest.surfaces.console exactly, served as an iframe", () => {
    const c = manifest.surfaces?.console as { routes: readonly string[]; iframe_path?: string; bundle?: string };
    expect([...c.routes]).toEqual(Object.keys(CONSOLE_ROUTES_MAP));
    expect(c.iframe_path).toBe("iframe/console/index.html");
    // The platform validator still requires a non-empty bundle string; no bundle file is built or served.
    expect(c.bundle).toBe("./dist/console.js");
  });
});

// ---------------------------------------------------------------------------
// Iframe route choice + Console host bridge
// ---------------------------------------------------------------------------


describe("resolveRoute — view from the host's route string", () => {
  test("the state page carries its workspace id", () => {
    expect(resolveRoute("workspaces/ws_1/state")).toEqual({ view: "state", params: { workspace_id: "ws_1" } });
    expect(resolveRoute("workspaces/ws%2F2/state")).toEqual({ view: "state", params: { workspace_id: "ws/2" } });
  });
  test("leading and trailing slashes are ignored", () => {
    expect(resolveRoute("/workspaces/ws_1/state/").params).toEqual({ workspace_id: "ws_1" });
    expect(resolveRoute("//workspaces/ws_1/state//").params).toEqual({ workspace_id: "ws_1" });
  });
  test("absent, empty or unknown routes show the state page without a workspace", () => {
    for (const r of [undefined, "", "/", "install", "workspaces/ws_1", "workspaces//state", "workspaces/a/b/state", "workspaces/%E0%A4%A/state"]) {
      expect(resolveRoute(r)).toEqual({ view: "state", params: {} });
    }
  });
});

test("_fmtEpoch shows a dash for a missing time", () => {
  expect(_fmtEpoch(undefined)).toBe("—");
});

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
function fakeWindow() {
  const listeners: Listener[] = [];
  const sent: { msg: any; origin: string }[] = [];
  const parent = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
  const win = {
    parent,
    document: { documentElement: { classList: { add() {}, remove() {} }, style: { setProperty() {} } } },
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: () => {},
  };
  const deliver = (origin: string, data: unknown, source: unknown = parent) => listeners.forEach((l) => l({ source, origin, data }));
  return { win: win as unknown as Window, sent, deliver };
}

describe("createHost — Console bridge", () => {
  test("acks the context, pins the Console origin and sends nothing to '*'", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    await host.whenReady();
    expect(sent[0]).toEqual({ msg: { type: "k9o:ext:ack" }, origin: "https://console.example" });
    host.toast("success", "Done.");
    expect(sent[1]?.origin).toBe("https://console.example");
    expect(sent.every((s) => s.origin !== "*")).toBe(true);
  });

  test("an api call resolves with the host's answer and rejects with its error", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const ok = host.api("GET", "/sync/status");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: { a: 1 } } });
    expect(await ok).toEqual({ status: 200, data: { a: 1 } });

    const bad = host.api("GET", "/sync/status?workspaceId=ws_1");
    const id2 = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id2, ok: false, status: 503, error: { code: "X", message: "down" } } });
    await expect(bad).rejects.toMatchObject({ code: "X", status: 503, message: "down" });
  });

  test("a reply from another origin or another window is ignored", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const p = host.api("GET", "/x");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    const reply = { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: {} } };
    deliver("https://evil.example", reply);
    deliver("https://console.example", reply, {});
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    host.dispose();
    await expect(p).rejects.toBeInstanceOf(ApiError);
  });

  test("refuses to call before the Console has answered", async () => {
    const { win } = fakeWindow();
    await expect(createHost(win).api("GET", "/x")).rejects.toMatchObject({ code: "API_NO_HOST" });
  });
});

test("applyTheme writes only custom properties", () => {
  const set: Record<string, string> = {};
  const cls = new Set<string>();
  const root = { style: { setProperty: (k: string, v: string) => (set[k] = v) }, classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c) } } as unknown as HTMLElement;
  applyTheme(root, { tokens: { "--color-text-primary": "#fff", color: "red" }, theme: "dark" });
  expect(set).toEqual({ "--color-text-primary": "#fff" });
  expect(cls.has("dark")).toBe(true);
});

describe("createHost — route from the context", () => {
  const ctx = (route?: unknown) => ({ type: "k9o:host:context", payload: route === undefined ? {} : { route } });

  test("a context without a route gives an empty route", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    expect(host.route()).toBe("");
    deliver("https://console.example", ctx());
    expect((await host.whenReady()).route).toBe("");
    expect(host.route()).toBe("");
  });

  test("reads the route and notifies when a later context changes it", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    host.onRoute((r) => seen.push(r));
    deliver("https://console.example", ctx("workspaces/ws_1/state"));
    await host.whenReady();
    expect(host.route()).toBe("workspaces/ws_1/state");
    deliver("https://console.example", ctx("workspaces/ws_1/state"));
    deliver("https://console.example", ctx("workspaces/ws_2/state"));
    deliver("https://console.example", ctx());
    expect(seen).toEqual(["workspaces/ws_1/state", "workspaces/ws_2/state", ""]);
  });

  test("a non-string route is ignored and unsubscribe stops notifications", () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    const off = host.onRoute((r) => seen.push(r));
    deliver("https://console.example", ctx(42));
    expect(host.route()).toBe("");
    off();
    deliver("https://console.example", ctx("workspaces/a/state"));
    expect(seen).toEqual([]);
  });

  test("a context from another window does not change the route", () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", ctx("workspaces/a/state"), {});
    expect(host.route()).toBe("");
  });
});


describe("selection helpers and empty state", () => {
  test("_needsSelection is true for undefined, empty and blank ids, false for a real id", () => {
    expect(_needsSelection(undefined)).toBe(true);
    expect(_needsSelection("")).toBe(true);
    expect(_needsSelection("  ")).toBe(true);
    expect(_needsSelection("ws_1")).toBe(false);
  });

  test("no workspace id renders the empty state, no install wizard, and issues no api() call", () => {
    const calls: unknown[][] = [];
    const host = { api: async (...a: unknown[]) => { calls.push(a); return { data: {} }; }, toast: () => {} };
    const html = renderToStaticMarkup(createElement(SyncStateDashboard as never, { host, params: {} } as never));
    expect(html).toContain("Connection and sync");
    expect(html).toContain("No workspace selected");
    expect(html).not.toMatch(/Install|Connect Notion|Backfill|Rotate/i);
    expect(calls).toHaveLength(0);
  });

  test("with an id the page renders its header and the workspace id", () => {
    const host = { api: async () => ({ data: {} }), toast: () => {} };
    const html = renderToStaticMarkup(createElement(SyncStateDashboard as never, { host, params: { workspace_id: "ws_1" } } as never));
    expect(html).not.toContain("No workspace selected");
    expect(html).toContain("ws_1");
  });

  test("page copy never says 'product'", async () => {
    const src = await Bun.file(new URL("../src/console.tsx", import.meta.url)).text();
    expect(src.toLowerCase()).not.toContain("product");
  });
});

describe("404 from /sync/status is an empty state, not an error", () => {
  test("_isNoSync is true only for an ApiError with status 404", () => {
    expect(_isNoSync(new ApiError("NOT_FOUND", "x", 404))).toBe(true);
    expect(_isNoSync(new ApiError("X", "x", 500))).toBe(false);
    expect(_isNoSync(new ApiError("X", "x", 503))).toBe(false);
    expect(_isNoSync(new Error("404"))).toBe(false);
  });

  test("the empty branch shows 'No sync recorded yet' with Refresh, and no error notice", () => {
    const host = { api: async () => ({ data: {} }), toast: () => {} };
    const html = renderToStaticMarkup(createElement(SyncStateDashboard as never, { host, params: { workspace_id: "ws_1" }, initial: { status: "empty" } } as never));
    expect(html).toContain("No sync recorded yet");
    expect(html).toContain("Refresh");
    expect(html).not.toContain("Couldn&#x27;t load");
    expect(html).not.toContain("Couldn't load");
  });

  test("any other error keeps the error notice", () => {
    const host = { api: async () => ({ data: {} }), toast: () => {} };
    const html = renderToStaticMarkup(createElement(SyncStateDashboard as never, { host, params: { workspace_id: "ws_1" }, initial: { status: "error", message: "boom" } } as never));
    expect(html).toMatch(/Couldn(&#x27;|')t load the sync state/);
    expect(html).not.toContain("No sync recorded yet");
  });

  test("a recorded:false answer shows the same empty state", () => {
    const host = { api: async () => ({ data: {} }), toast: () => {} };
    const data = { workspace_id: "ws_1", recorded: false, workspace_name: "", page_count: 0, database_count: 0, database_row_count: 0, comment_count: 0, per_event_type: [] };
    const html = renderToStaticMarkup(createElement(SyncStateDashboard as never, { host, params: { workspace_id: "ws_1" }, initial: { status: "loaded", data } } as never));
    expect(html).toContain("No sync recorded yet");
  });
});
