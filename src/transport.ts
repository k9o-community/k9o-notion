/**
 * k9o-notion: the one place a Notion request leaves this extension.
 *
 * The extension holds no Notion credential: not a token, not a ciphertext, not a reference. The operator binds the
 * credential in the Console to the declared role (`notion-api`); this function asks the platform to send the request
 * (`POST /@<project>/extensions/notion/credentials/notion-api/send`, grant `egress authenticated_send notion-api`), and
 * the platform attaches the credential and the destination host inside its own boundary. A request therefore carries a
 * one url on the bound host (`api.notion.com`): core checks it against the binding.
 *
 * `AuthenticatedSender` mirrors that platform verb. Production wires `credentialsSender` over the SDK's
 * `k9o.credentials.send`. Where no sender is available `refusingSender` refuses without any network I/O.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { notionError, NotionErrorCode } from "./errors.ts";

/** The role the manifest declares and the operator binds. */
export const NOTION_ROLE = "notion-api";
export const NOTION_VERSION = "2022-06-28";
/** Every Notion REST path starts here. */
export const NOTION_PATH_PREFIX = "/v1";
/** The one host the \`notion-api\` role is bound to; core checks every send's url against the binding. */
export const NOTION_API = "https://api.notion.com";

export type SenderRequest = {
  method: string;
  /** Path and query, starting with "/". The sender joins it to the one bound host. */
  path: string;
  headers?: Record<string, string>;
  body?: string;
};

export type SenderResponse = {
  status: number;
  headers: Record<string, string>;
  body: string;
};

/** Mirrors the platform verb `authenticated_send(role, request)`. */
export interface AuthenticatedSender {
  send(role: string, request: SenderRequest): Promise<SenderResponse>;
}

/** The platform's `k9o.credentials.send`, as far as this extension needs it. */
export interface CredentialsClient {
  send(
    role: string,
    request: { method: string; url: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;
}

export function credentialsSender(credentials: CredentialsClient): AuthenticatedSender {
  return {
    async send(role, request) {
      const res = await credentials.send(role, {
        method: request.method,
        url: `${NOTION_API}${request.path}`,
        ...(request.headers !== undefined ? { headers: request.headers } : {}),
        ...(request.body !== undefined ? { body: request.body } : {}),
      });
      return { status: res.status, headers: res.headers, body: new TextDecoder().decode(res.body) };
    },
  };
}

/** The default where no sender is wired: refuses, makes no request. */
export const refusingSender: AuthenticatedSender = {
  async send() {
    throw notionError(
      NotionErrorCode.NOTION_CREDENTIAL_UNAVAILABLE,
      "no credential sender is wired to this function; the operator binds the notion-api role in the Console",
    );
  },
};

/** The sender for a client: the platform's `credentials` namespace when the client has one, else the refusing sender. */
export function senderFor(k9o: ExtensionClient): AuthenticatedSender {
  const credentials = (k9o as unknown as { credentials?: CredentialsClient }).credentials;
  return credentials !== undefined ? credentialsSender(credentials) : refusingSender;
}
