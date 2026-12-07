/**
 * Packaged sandbox function for k9o-notion (R18 signed function image).
 *
 * Serves two things:
 *   - the Console BFF route `GET /sync/status` (src/bff.ts), which reads only the extension's own tables and calls Notion nowhere;
 *   - the outbound routes of src/routes.ts, each one Notion call through `k9o.credentials.send` on the `notion-api` role. Core
 *     adds the credential; this function holds none.
 * The manifest declares no `webhookIngress` (Notion has no webhooks for public integrations), so none is registered here. Nothing
 * here polls Notion or runs on a schedule: this file imports none of the polling, backfill or store modules.
 *
 * The registry client below is built from an inert boot context and does no I/O; the plugin token is minted per
 * dispatch and arrives on the frame, so each handler builds its own client from `ctx.client`.
 */
import { createExtensionClient, startInvokeServer } from "@k9o/extension-runtime";
import { registerBff } from "../src/bff.ts";
import { ROUTES, registerRoutes } from "../src/routes.ts";
import { makeDepsFor } from "./wiring.ts";

const EXTENSION_SLUG = "notion";

const registry = createExtensionClient({
  context: { pluginToken: "boot-inert", baseUrl: "http://127.0.0.1:0", projectId: "boot", projectSlug: "boot" },
});

registerBff(registry.bff, EXTENSION_SLUG);

// The outbound routes. Each handler builds its own client from `ctx.client`.
registerRoutes(
  registry.bff,
  ROUTES,
  makeDepsFor((ctx) => createExtensionClient({ context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG } })),
);

startInvokeServer(registry.functions, {
  bff: registry.bff,
  hooks: registry.hooks,
  webhookIngress: registry.webhookIngress,
});
