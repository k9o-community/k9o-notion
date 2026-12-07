/**
 * The extension holds no credential: nothing under src/ may call the platform's key service (`kibo.`) or carry an
 * `Authorization` header. The platform adds the Notion credential to each request (`credentials.send`). function/config-reader.ts is
 * outside src/ on purpose: it carries the platform's own per-dispatch token to the platform's config route, not a Notion credential.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";

function sources(dir: URL): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const u = new URL(e.name + (e.isDirectory() ? "/" : ""), dir);
    if (e.isDirectory()) out.push(...sources(u));
    else if (/\.(tsx?|json)$/.test(e.name)) out.push(u.pathname);
  }
  return out;
}

describe("no token code in src/", () => {
  const files = sources(new URL("../src/", import.meta.url));

  test("the sweep reads files", () => {
    expect(files.length).toBeGreaterThan(8);
  });

  test("no file contains `kibo.`", () => {
    for (const f of files) expect([f, /kibo\./i.test(readFileSync(f, "utf8"))]).toEqual([f, false]);
  });

  test("no file carries an Authorization header", () => {
    for (const f of files) expect([f, /authorization/i.test(readFileSync(f, "utf8"))]).toEqual([f, false]);
  });

  // function/ is swept too. The one allowed header is the platform's own per-dispatch token on the read of this install's config
  // route (function/config-reader.ts): exactly one occurrence, and the request url is that config route and nothing else.
  test("function/ carries no Notion credential: the only Authorization header is the config read's", () => {
    const fnFiles = sources(new URL("../function/", import.meta.url));
    expect(fnFiles.length).toBeGreaterThan(1);
    for (const f of fnFiles) {
      const text = readFileSync(f, "utf8");
      expect([f, /kibo\./i.test(text)]).toEqual([f, false]);
      const n = (text.match(/authorization\s*:/gi) ?? []).length;
      expect([f, n]).toEqual([f, f.endsWith("/function/config-reader.ts") ? 1 : 0]);
    }
    const reader = readFileSync(new URL("../function/config-reader.ts", import.meta.url), "utf8");
    expect(reader).toContain("/extensions/${encodeURIComponent(client.extensionSlug)}/config`");
    expect((reader.match(/fetchFn\(/g) ?? []).length).toBe(1);
  });

  test("no file keeps a token cipher, a getToken or an OAuth exchange", () => {
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const w of ["TokenCipher", "getToken", "accessCt", "refreshCt", "exchangeCode", "refreshTokens", "decrypt("]) expect([f, w, text.includes(w)]).toEqual([f, w, false]);
    }
  });

  test("the OAuth modules are gone", () => {
    for (const n of ["oauth.ts", "oauth-redirect.ts"]) expect(existsSync(new URL(`../src/${n}`, import.meta.url))).toBe(false);
  });

  // The served closure: function/main.ts and what it imports, followed through relative imports. None of it may reach the
  // unserved polling, backfill or store modules, so no scheduler or poll is served.
  test("function/main.ts imports no polling, backfill, store or main module, directly or through what it imports", () => {
    const seen = new Set<string>();
    const walk = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/from\s+"(\.[^"]+)"/g)) walk(new URL(m[1]!, `file://${file}`).pathname);
    };
    walk(new URL("../function/main.ts", import.meta.url).pathname);
    const names = [...seen].map((f) => f.slice(f.lastIndexOf("/") + 1));
    for (const banned of ["polling.ts", "backfill.ts", "store.ts", "main.ts"]) {
      const hits = [...seen].filter((f) => f.endsWith(`/${banned}`) && !(banned === "main.ts" && f.endsWith("/function/main.ts")));
      expect([banned, hits]).toEqual([banned, []]);
    }
    for (const want of ["routes.ts", "vendor.ts", "outbound.ts", "settings.ts", "transport.ts", "bff.ts"]) expect(names).toContain(want);
  });

  test("the sweep catches what it names", () => {
    expect(/kibo\./i.test("await k9o.kibo.decrypt(x)")).toBe(true);
    expect(/authorization/i.test("{ Authorization: `Bearer ${t}` }")).toBe(true);
  });
});
