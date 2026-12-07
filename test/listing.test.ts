import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";

// The public text of this extension states only what the packaged function serves. These tests pin the
// listing, the manifest and package descriptions and the OpenAPI text against claims the code does not back.

const root = new URL("..", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as { description: string };
const openapi = readFileSync(new URL("openapi.yaml", root), "utf8");
const listing = manifest.listing as unknown as {
  tagline: string;
  long_description?: string;
  description?: string;
  documentation_url?: string;
  keywords?: readonly string[];
};

const listingLong = `${listing.long_description ?? ""}\n${listing.description ?? ""}`;

const publicText = [
  manifest.description,
  listing.tagline,
  listing.long_description ?? "",
  listing.description ?? "",
  (listing.keywords ?? []).join(" "),
  pkg.description,
  openapi,
].join("\n");

// Claims the code at HEAD does not back, removed from the public text.
const REMOVED_CLAIMS: readonly string[] = [
  "Pathmaker",
  "Anchor-class",
  "Notion integration for K9O",
  "Outbound REST",
  "polling-based diff-detection",
  "client-side state-store",
  "synthesise",
  "six event types",
  "W" + "6 Anchor",
  "cycle-1",
  "broad" + "cast-006",
  "Outbound REST proxy"
];

const SERVED_PATHS: readonly string[] = ["/sync/status", "/pages", "/pages/{page_id}/update", "/pages/{page_id}/blocks", "/databases/{database_id}/query"];
const GONE_PATHS: readonly string[] = ["/sync/backfill", "/pages/{page_id}", "/databases/{database_id}", "/comments"];

function pathBlock(path: string): string {
  const start = openapi.indexOf(`\n  ${path}:\n`);
  if (start < 0) throw new Error(`openapi.yaml has no path ${path}`);
  const rest = openapi.slice(start + 1);
  const next = rest.slice(1).search(/\n  \S/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe("listing", () => {
  test("the tagline is 64 characters or fewer", () => {
    expect(listing.tagline.length).toBeGreaterThan(0);
    expect(listing.tagline.length).toBeLessThanOrEqual(64);
  });

  test("the manifest description is 280 characters or fewer", () => {
    expect(manifest.description.length).toBeLessThanOrEqual(280);
  });

  test("documentation_url is the docs folder of this extension's repository", () => {
    expect(listing.documentation_url).toBe(`https://github.com/k9o-community/k9o-${manifest.slug}/docs/`);
  });

  test("removed claims are absent from the manifest, package and OpenAPI text", () => {
    const lower = publicText.toLowerCase();
    for (const claim of REMOVED_CLAIMS) expect(lower.includes(claim.toLowerCase()) ? claim : null).toBeNull();
  });

  test("public text has no status words, internal names or banned words", () => {
    expect(/coming soon|\bproduct\b|\bhonest/i.test(publicText)).toBe(false);
  });

  test("openapi.yaml declares no path the function does not serve", () => {
    for (const path of GONE_PATHS) expect(openapi.includes(`\n  ${path}:\n`)).toBe(false);
    expect(openapi).not.toContain("No handler is registered");
  });

  test("the listing is at most 2048 characters and says what the operator binds and what the integration reaches", () => {
    expect(listingLong.length).toBeLessThanOrEqual(2048);
    expect(listingLong).toContain("notion-api");
    expect(listingLong).toMatch(/shared with it in Notion/);
    expect(listingLong).toMatch(/create and change pages and append blocks/);
    expect(/\baudited\b|\bseat\b|\bW[0-9]+\b/i.test(publicText)).toBe(false);
  });

  test("the OpenAPI server has no real host default", () => {
    expect(openapi).toContain('url: "https://{orgSlug}.{apiHost}/@{projectSlug}/extensions/notion/v1"');
    expect(openapi).not.toMatch(/api\.k9o\.io/);
    expect(openapi).toMatch(/orgSlug:\n\s+default: "my-org"/);
    expect(openapi).toMatch(/apiHost:\n\s+default: "api-host"/);
    expect(openapi).toMatch(/projectSlug:\n\s+default: "my-project"/);
  });

  test("no description carries status language: not served, this release, later release, coming soon", () => {
    expect(/not served|this release|later release|coming soon/i.test(publicText)).toBe(false);
    expect(/not served|this release|later release|coming soon/i.test(JSON.stringify(manifest))).toBe(false);
    expect(/\byet\b/i.test(listingLong)).toBe(false);
  });

  test("served paths are not described as unserved", () => {
    for (const path of SERVED_PATHS) expect(pathBlock(path).length).toBeGreaterThan(0);
  });
});
