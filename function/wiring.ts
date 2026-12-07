/**
 * k9o-notion: the production dependencies of the outbound routes (src/routes.ts).
 *
 * Calls to Notion go through `k9o.credentials.send` on the `notion-api` role (src/transport.ts): core adds the credential and
 * chooses the destination. The install's settings are read per request from the install's own config route with the
 * dispatch's plugin token (function/config-reader.ts); when they cannot be read the route refuses. A request body never
 * supplies one.
 */
import type { DispatchContext, ExtensionClient } from "@k9o/extension-runtime";
import { emitOutboundCall } from "../src/call-audit.ts";
import type { DepsFor, RateTables } from "../src/routes.ts";
import type { SettingsReader } from "../src/settings.ts";
import { senderFor } from "../src/transport.ts";
import { configSettingsReader, type FetchFn } from "./config-reader.ts";

export type SettingsFor = (ctx: DispatchContext) => SettingsReader;

export const defaultSettingsFor = (extensionSlug: string, fetchFn?: FetchFn): SettingsFor => (ctx) =>
  configSettingsReader(
    {
      baseUrl: ctx.client.baseUrl ?? "",
      projectSlug: ctx.client.projectSlug ?? "",
      extensionSlug: ctx.client.extensionSlug ?? extensionSlug,
      pluginToken: ctx.client.pluginToken ?? "",
    },
    fetchFn,
  );

export function makeDepsFor(clientFor: (ctx: DispatchContext) => ExtensionClient, settingsFor: SettingsFor = defaultSettingsFor("notion")): DepsFor {
  return (ctx) => {
    const client = clientFor(ctx);
    return {
      sender: senderFor(client),
      tables: client.tables as unknown as RateTables,
      settings: settingsFor(ctx),
      audit: (e) => emitOutboundCall(client.audit, e),
    };
  };
}
