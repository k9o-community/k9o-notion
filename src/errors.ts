/**
 * k9o-notion — NOTION_* error code namespace.
 *
 * Extension-typed-binding error codes.
 * These codes are emitted by the notion extension
 * only; K9O_* platform codes remain platform-emitted exclusively.
 *
 * All codes map to the HTTP status and trigger condition documented in
 * the error contract.
 */

export const NotionErrorCode = {
  /** Notion API 3-RPS rate-limit hit; adaptive backoff applied. */
  NOTION_API_RATE_LIMITED: "NOTION_API_RATE_LIMITED",

  /**
   * Notion refused the bound credential (401): the operator revoked the integration token or bound a wrong one.
   * The operator rebinds the `notion-api` role in the Console.
   */
  NOTION_OAUTH_REVOKED: "NOTION_OAUTH_REVOKED",

  /**
   * Outbound API call references a Notion page or database that does not exist
   * or has been archived.
   */
  NOTION_OBJECT_NOT_FOUND: "NOTION_OBJECT_NOT_FOUND",

  /**
   * Polling cursor lag exceeds the `max_polling_lag_pages` feature flag ceiling.
   * Workspace too large for current polling cadence; operator action required.
   */
  NOTION_POLLING_LAG_EXCEEDED: "NOTION_POLLING_LAG_EXCEEDED",

  /**
   * Page block tree exceeds the `max_block_tree_depth` feature flag depth.
   * Content truncated at the configured depth limit.
   */
  NOTION_BLOCK_TREE_DEPTH_EXCEEDED: "NOTION_BLOCK_TREE_DEPTH_EXCEEDED",

  /**
   * No credential sender is available to this function (the platform's `k9o.credentials.send` is not wired), or the
   * operator has not bound the `notion-api` role. The function makes no request.
   */
  NOTION_CREDENTIAL_UNAVAILABLE: "NOTION_CREDENTIAL_UNAVAILABLE",
} as const;

export type NotionErrorCode = (typeof NotionErrorCode)[keyof typeof NotionErrorCode];

/**
 * HTTP status codes paired with each NOTION_* error code.
 */
export const NOTION_ERROR_HTTP_STATUS: Record<NotionErrorCode, number> = {
  NOTION_API_RATE_LIMITED: 503,
  NOTION_OAUTH_REVOKED: 401,
  NOTION_OBJECT_NOT_FOUND: 404,
  NOTION_POLLING_LAG_EXCEEDED: 503,
  NOTION_BLOCK_TREE_DEPTH_EXCEEDED: 413,
  NOTION_CREDENTIAL_UNAVAILABLE: 503,
};

/**
 * notionError — build a structured error envelope for a NOTION_* code.
 *
 * Callers throw the returned Error; the gateway maps the attached `code` and
 * `httpStatus` onto the wire error envelope.
 */
export function notionError(code: NotionErrorCode, detail?: string): Error {
  const msg = detail ? `${code}: ${detail}` : code;
  const err = new Error(msg) as Error & { code: NotionErrorCode; httpStatus: number };
  err.code = code;
  err.httpStatus = NOTION_ERROR_HTTP_STATUS[code];
  return err;
}
