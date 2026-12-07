/**
 * The manifest against the signer's own validator. The validator lives in the framework repository; point
 * K9O_MANIFEST_VALIDATOR at its `validate.ts` (the module that exports `validateManifest`) to run this. Without it the test is skipped.
 */
import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";
import { parseSettings } from "../src/settings.ts";

const path = process.env["K9O_MANIFEST_VALIDATOR"];
const PROTECTED = ["outbound_api_rate_limit_per_minute"] as const;

describe("manifest validates", () => {
  (path === undefined || path === "" ? test.skip : test)("validateManifest accepts the manifest and emits the setting as protected", async () => {
    const v = (await import(path as string)) as { validateManifest: (m: unknown) => { ok: boolean; error?: unknown; value?: { requires?: unknown; install_config?: unknown } } };
    const r = v.validateManifest(manifest);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.value?.requires).toBeDefined();
    expect(r.value?.install_config).toBeDefined();
    const emitted = (r.value?.install_config ?? []) as Array<{ key: string; protected?: boolean }>;
    for (const k of PROTECTED) expect([k, emitted.find((c) => c.key === k)?.protected]).toEqual([k, true]);
  });

  test("the one setting is the rate ceiling and it is protected, so a change needs a fresh step-up", () => {
    for (const k of PROTECTED) expect([k, (manifest.install_config ?? []).find((c) => c.key === k)?.protected]).toEqual([k, true]);
    expect((manifest.install_config ?? []).map((c) => c.key)).toEqual([...PROTECTED]);
  });

  test("the setting avoids the words the validator reserves for destinations and credentials", () => {
    const re = /\b(urls?|uris?|hosts?|hostnames?|domains?|endpoints?|origins?|secrets?|tokens?|passwords?|credentials?|bearer)\b/i;
    for (const c of manifest.install_config ?? []) expect([c.key, re.test(`${c.key} ${c.label} ${c.description}`.replace(/_/g, " "))]).toEqual([c.key, false]);
  });

  test("the declared default is 180 a minute with -1 as the one sentinel", () => {
    expect((manifest.install_config ?? [])[0]).toMatchObject({ key: "outbound_api_rate_limit_per_minute", type: "integer", default: 180, min: 1, max: 100000, sentinels: [-1] });
  });

  test("the role, the grant and no credential in the manifest", () => {
    expect(manifest.requires).toEqual([{ role: "notion-api", shape: "bearer", issuer: "notion", destination_hosts: ["api.notion.com"] }]);
    expect(manifest.permissions.filter((p) => p.domain === "egress")).toEqual([{ domain: "egress", action: "authenticated_send", qualifier: ["notion-api"] }]);
  });

  test("the retired feature flags and the polling and backfill settings are not declared", () => {
    expect((manifest as { feature_flags?: unknown }).feature_flags).toBeUndefined();
    const keys = JSON.stringify(manifest.install_config ?? []);
    for (const k of ["transparency_anchor_emit_enabled", "custody_mode_mandatory", "context_auto_index_enabled", "polling_interval_seconds", "enabled_event_types", "max_polling_lag_pages", "backfill_max_pages_per_workspace", "max_block_tree_depth", "max_workspaces_per_project", "mc_"]) expect(keys).not.toContain(k);
  });

  test("no event type setting and no drop table: nothing is ingested", () => {
    expect(manifest.schema?.tables).not.toContain("notion_dropped_counts");
    expect(manifest.webhookIngress).toBeUndefined();
    expect(manifest.permissions.some((p) => p.domain === "webhooks")).toBe(false);
  });

  test("parseSettings: a missing, mistyped or out-of-bounds value is unreadable, never a default", () => {
    expect(parseSettings({ outbound_api_rate_limit_per_minute: 180 })).toEqual({ outboundApiRateLimitPerMinute: 180 });
    expect(parseSettings({ outbound_api_rate_limit_per_minute: -1 })).toEqual({ outboundApiRateLimitPerMinute: -1 });
    for (const v of [undefined, "180", 0, -2, 1.5, 100001, null]) expect([String(v), parseSettings({ outbound_api_rate_limit_per_minute: v })]).toEqual([String(v), undefined]);
    expect(parseSettings({})).toBeUndefined();
  });
});
