/**
 * k9o-notion: the one Notion call behind each outbound route, and the checks every request passes first.
 *
 * The request goes out through the extension's transport (src/transport.ts: `credentials.send` on the `notion-api` role, a
 * path under /v1 and no host); core adds the credential and chooses the destination. Nothing here holds a secret or sets a
 * credential header. The `Notion-Version` header is the constant in transport.ts, never taken from a request.
 *
 * One call per route, no retry. A Notion answer is read into a closed set of fields by the route; no Notion body, message or
 * code is passed on, and no Retry-After. Errors:
 *   - 429                                           -> 503 NOTION_API_RATE_LIMITED
 *   - 404                                           -> 404 NOTION_OBJECT_NOT_FOUND
 *   - 400                                           -> 400 K9O_VALIDATION_ERROR (fixed text)
 *   - 401, 403, 409, 410, any other failure         -> 502 K9O_UPSTREAM_UNAVAILABLE, with the status only
 *   - the role is not bound (core refuses the send) -> 409 K9O_STATE_CONFLICT, reason credential_not_bound
 */
import { NOTION_ERROR_HTTP_STATUS, NotionErrorCode } from "./errors.ts";
import { NOTION_PATH_PREFIX, NOTION_ROLE, NOTION_VERSION, type AuthenticatedSender } from "./transport.ts";

export type RouteError = { status: number; code: string; message: string; context?: Record<string, unknown> };

/** What a call came to: the parsed 2xx answer, or the error to give back. `statusClass` is for the audit event. */
export type CallResult =
  | { ok: true; status: number; json: Record<string, unknown>; statusClass: string }
  | { ok: false; error: RouteError; statusClass: string };

const classOf = (status: number): string => `${Math.floor(status / 100)}xx`;

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether a thrown send error is core saying the role has no credential bound to this install. */
export function isNotBound(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return (e as { code?: unknown }).code === "K9O_CREDENTIAL_ROLE_UNBOUND";
}

/** A path segment is encoded; an id has already matched the id pattern, which has no dot and no slash. */
export const enc = (segment: string): string => encodeURIComponent(segment);

export async function callNotion(
  sender: AuthenticatedSender,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: Record<string, unknown>,
): Promise<CallResult> {
  let res: Awaited<ReturnType<AuthenticatedSender["send"]>>;
  try {
    res = await sender.send(NOTION_ROLE, {
      method,
      path: `${NOTION_PATH_PREFIX}${path}`,
      headers: { "Notion-Version": NOTION_VERSION, Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    if (isNotBound(e)) {
      return { ok: false, statusClass: "unsent", error: { status: 409, code: "K9O_STATE_CONFLICT", message: "No Notion credential is bound to this install. Nothing was sent.", context: { reason: "credential_not_bound" } } };
    }
    // Never echo what was thrown: it could hold a body.
    return { ok: false, statusClass: "unsent", error: { status: 502, code: "K9O_UPSTREAM_UNAVAILABLE", message: "Notion could not be reached." } };
  }

  const status = res.status;
  if (status === 429) {
    const code = NotionErrorCode.NOTION_API_RATE_LIMITED;
    return { ok: false, statusClass: classOf(status), error: { status: NOTION_ERROR_HTTP_STATUS[code], code, message: "Notion's rate limit was reached." } };
  }
  if (status === 404) {
    const code = NotionErrorCode.NOTION_OBJECT_NOT_FOUND;
    return { ok: false, statusClass: classOf(status), error: { status: NOTION_ERROR_HTTP_STATUS[code], code, message: "The page, block or database was not found, or it is not shared with the integration." } };
  }
  if (status === 400) {
    return { ok: false, statusClass: classOf(status), error: { status: 400, code: "K9O_VALIDATION_ERROR", message: "Notion did not accept the request." } };
  }
  if (status < 200 || status > 299) {
    return { ok: false, statusClass: classOf(status), error: { status: 502, code: "K9O_UPSTREAM_UNAVAILABLE", message: "Notion answered with an error.", context: { status } } };
  }
  try {
    const parsed: unknown = JSON.parse(res.body);
    if (isObj(parsed)) return { ok: true, status, json: parsed, statusClass: "2xx" };
  } catch {
    // fall through
  }
  return { ok: false, statusClass: "2xx", error: { status: 502, code: "K9O_UPSTREAM_UNAVAILABLE", message: "Notion's answer could not be read.", context: { status } } };
}
