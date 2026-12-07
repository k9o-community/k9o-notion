/**
 * k9o-notion — audit event builders for the side-effect contract.
 *
 * All events use the extension-self-cataloguing namespace:
 *   extension.notion.<resource>.<event>
 *
 * Audit-vs-telemetry discipline:
 *   INCLUDED in audit ledger:
 *     install.completed / install.removed
 *     polling.cycle_completed (aggregate — objects-scanned + objects-changed + duration-ms)
 *     polling.rate_limited_backoff (reactive-detection; Notion 429)
 *     outbound_api.proposed / applied / rejected / failed
 *     sync.backfill_started / backfill_completed / backfill_failed
 *   EXCLUDED from audit ledger (high-volume; aggregated under cycle_completed):
 *     per-object synthesised event (page.created, database.updated, etc.)
 *     per-poll-tick
 *
 * Callers pass the k9o.audit.emit binding from poll() / installComplete() /
 * uninstall() / processPolledEvent() / outbound wrappers so the emit surface
 * is injectable and unit-testable without a live ExtensionClient.
 */

// ---------------------------------------------------------------------------
// Emit-function type (mirrors AuditNamespace.emit from @k9o/extensions)
// ---------------------------------------------------------------------------

export type AuditEmitFn = (
  eventType: string,
  payload: Record<string, unknown>,
) => Promise<void>;

// ---------------------------------------------------------------------------
// install.completed
// ---------------------------------------------------------------------------

export type InstallCompletedPayload = {
  workspaceId: string;
  workspaceName: string;
  /** "workspace" | "user" — Notion owner type of the connection. */
  owner?: string;
};

/**
 * buildInstallCompleted — emit extension.notion.install.completed.
 *
 * Called from installComplete() after the connection is made in the Console.
 */
export async function buildInstallCompleted(
  emit: AuditEmitFn,
  payload: InstallCompletedPayload,
): Promise<void> {
  await emit("extension.notion.install.completed", {
    workspace_id: payload.workspaceId,
    workspace_name: payload.workspaceName,
    ...(payload.owner !== undefined ? { owner: payload.owner } : {}),
  });
}

// ---------------------------------------------------------------------------
// install.removed
// ---------------------------------------------------------------------------

export type InstallRemovedPayload = {
  workspaceId: string;
};

/**
 * buildInstallRemoved — emit extension.notion.install.removed.
 *
 * Called from uninstall() before state is cleared. workspaceId may be empty
 * string if tokens were never resolved (install aborted before complete).
 */
export async function buildInstallRemoved(
  emit: AuditEmitFn,
  payload: InstallRemovedPayload,
): Promise<void> {
  await emit("extension.notion.install.removed", {
    workspace_id: payload.workspaceId,
  });
}

// ---------------------------------------------------------------------------
// polling.cycle_completed
// ---------------------------------------------------------------------------

export type PollingCycleCompletedPayload = {
  workspaceId: string;
  /** Total objects returned by the Notion Search API in this cycle. */
  objectsScanned: number;
  /** Objects that produced a new PolledEvent (new or changed). */
  objectsChanged: number;
  /** Wall-clock duration of the poll cycle in milliseconds. */
  durationMs: number;
  /** True if the lastEditedCursor advanced during this cycle. */
  cursorAdvanced: boolean;
  /** The new cursor value (ISO timestamp) after this cycle; empty if unchanged. */
  newCursor: string;
};

/**
 * buildPollingCycleCompleted — emit extension.notion.polling.cycle_completed.
 *
 * Called at the end of each successful poll() invocation, whether or not any
 * changes were detected. Provides aggregate throughput data for the audit ledger.
 */
export async function buildPollingCycleCompleted(
  emit: AuditEmitFn,
  payload: PollingCycleCompletedPayload,
): Promise<void> {
  await emit("extension.notion.polling.cycle_completed", {
    workspace_id: payload.workspaceId,
    objects_scanned: payload.objectsScanned,
    objects_changed: payload.objectsChanged,
    duration_ms: payload.durationMs,
    cursor_advanced: payload.cursorAdvanced,
    new_cursor: payload.newCursor,
  });
}

// ---------------------------------------------------------------------------
// polling.rate_limited_backoff
// ---------------------------------------------------------------------------

export type RateLimitedBackoffPayload = {
  workspaceId: string;
  /** Current backoff delay in milliseconds (from advanceBackoff result). */
  backoffDelayMs: number;
  /** Wall-clock timestamp (ms) when the backoff window expires. */
  resumeAtMs: number;
  /** Notion API path that triggered the 429. */
  path: string;
};

/**
 * buildRateLimitedBackoff — emit extension.notion.polling.rate_limited_backoff.
 *
 * Called from poll()'s 429 catch block, after advanceBackoff() updates state.
 * Reactive-detection event: provides forensic visibility into backoff progression.
 */
export async function buildRateLimitedBackoff(
  emit: AuditEmitFn,
  payload: RateLimitedBackoffPayload,
): Promise<void> {
  await emit("extension.notion.polling.rate_limited_backoff", {
    workspace_id: payload.workspaceId,
    backoff_delay_ms: payload.backoffDelayMs,
    resume_at_ms: payload.resumeAtMs,
    path: payload.path,
  });
}

// ---------------------------------------------------------------------------
// outbound_api.proposed
// ---------------------------------------------------------------------------

export type OutboundApiProposedPayload = {
  workspaceId: string;
  /** Notion API path (relative to /v1). */
  path: string;
  method: string;
  /** True when a Maker-Checker policy gates this call. */
  mcRequired: boolean;
};

/**
 * buildOutboundApiProposed — emit extension.notion.outbound_api.proposed.
 *
 * Called before executing an outbound Notion REST call that has been
 * submitted to the Maker-Checker queue. If mcRequired is false the call
 * proceeds immediately and outbound_api.applied follows without a
 * corresponding proposed event (direct-apply path).
 */
export async function buildOutboundApiProposed(
  emit: AuditEmitFn,
  payload: OutboundApiProposedPayload,
): Promise<void> {
  await emit("extension.notion.outbound_api.proposed", {
    workspace_id: payload.workspaceId,
    path: payload.path,
    method: payload.method,
    mc_required: payload.mcRequired,
  });
}

// ---------------------------------------------------------------------------
// outbound_api.applied
// ---------------------------------------------------------------------------

export type OutboundApiAppliedPayload = {
  workspaceId: string;
  path: string;
  method: string;
  /** Round-trip duration for the Notion REST call in milliseconds. */
  durationMs: number;
  /** HTTP status code returned by Notion. */
  status: number;
};

/**
 * buildOutboundApiApplied — emit extension.notion.outbound_api.applied.
 *
 * Called after a successful Notion REST call completes. Captures round-trip
 * latency for SLA monitoring and audit correlation.
 */
export async function buildOutboundApiApplied(
  emit: AuditEmitFn,
  payload: OutboundApiAppliedPayload,
): Promise<void> {
  await emit("extension.notion.outbound_api.applied", {
    workspace_id: payload.workspaceId,
    path: payload.path,
    method: payload.method,
    duration_ms: payload.durationMs,
    status: payload.status,
  });
}

// ---------------------------------------------------------------------------
// outbound_api.rejected
// ---------------------------------------------------------------------------

export type OutboundApiRejectedPayload = {
  workspaceId: string;
  path: string;
  method: string;
  /** Human-readable reason for rejection (Maker-Checker policy denial or
   *  pre-call validation failure). */
  reason: string;
};

/**
 * buildOutboundApiRejected — emit extension.notion.outbound_api.rejected.
 *
 * Called when a Maker-Checker check denies the outbound call, or when the
 * call is rejected by pre-call validation (e.g. policy scope check).
 */
export async function buildOutboundApiRejected(
  emit: AuditEmitFn,
  payload: OutboundApiRejectedPayload,
): Promise<void> {
  await emit("extension.notion.outbound_api.rejected", {
    workspace_id: payload.workspaceId,
    path: payload.path,
    method: payload.method,
    reason: payload.reason,
  });
}

// ---------------------------------------------------------------------------
// outbound_api.failed
// ---------------------------------------------------------------------------

export type OutboundApiFailedPayload = {
  workspaceId: string;
  path: string;
  method: string;
  /** Extension-scoped error code (NOTION_* prefix). */
  errorCode: string;
  /** HTTP status code returned by Notion (0 if network-level failure). */
  status: number;
};

/**
 * buildOutboundApiFailed — emit extension.notion.outbound_api.failed.
 *
 * Called when a Notion REST call returns a non-2xx response or throws a
 * network-level error. Provides errorCode correlation for the audit trail.
 */
export async function buildOutboundApiFailed(
  emit: AuditEmitFn,
  payload: OutboundApiFailedPayload,
): Promise<void> {
  await emit("extension.notion.outbound_api.failed", {
    workspace_id: payload.workspaceId,
    path: payload.path,
    method: payload.method,
    error_code: payload.errorCode,
    status: payload.status,
  });
}

// ---------------------------------------------------------------------------
// sync.backfill_started
// ---------------------------------------------------------------------------

export type SyncBackfillStartedPayload = {
  workspaceId: string;
  /** Per-config ceiling; -1 means no cap. */
  maxPages: number;
};

/**
 * buildSyncBackfillStarted — emit extension.notion.sync.backfill_started.
 *
 * Called at the beginning of the post-install full-workspace backfill sweep.
 */
export async function buildSyncBackfillStarted(
  emit: AuditEmitFn,
  payload: SyncBackfillStartedPayload,
): Promise<void> {
  await emit("extension.notion.sync.backfill_started", {
    workspace_id: payload.workspaceId,
    max_pages: payload.maxPages,
  });
}

// ---------------------------------------------------------------------------
// sync.backfill_completed
// ---------------------------------------------------------------------------

export type SyncBackfillCompletedPayload = {
  workspaceId: string;
  pagesProcessed: number;
  durationMs: number;
};

/**
 * buildSyncBackfillCompleted — emit extension.notion.sync.backfill_completed.
 */
export async function buildSyncBackfillCompleted(
  emit: AuditEmitFn,
  payload: SyncBackfillCompletedPayload,
): Promise<void> {
  await emit("extension.notion.sync.backfill_completed", {
    workspace_id: payload.workspaceId,
    pages_processed: payload.pagesProcessed,
    duration_ms: payload.durationMs,
  });
}

// ---------------------------------------------------------------------------
// sync.backfill_failed
// ---------------------------------------------------------------------------

export type SyncBackfillFailedPayload = {
  workspaceId: string;
  /** Extension-scoped error code (NOTION_* prefix). */
  errorCode: string;
  /** Pages processed before failure; used for resume-from-cursor logic. */
  pagesProcessed: number;
  durationMs: number;
};

/**
 * buildSyncBackfillFailed — emit extension.notion.sync.backfill_failed.
 *
 * Called on backfill abort. Poll cursor retains its last-advanced value so
 * the next regular poll cycle resumes from the correct position.
 */
export async function buildSyncBackfillFailed(
  emit: AuditEmitFn,
  payload: SyncBackfillFailedPayload,
): Promise<void> {
  await emit("extension.notion.sync.backfill_failed", {
    workspace_id: payload.workspaceId,
    error_code: payload.errorCode,
    pages_processed: payload.pagesProcessed,
    duration_ms: payload.durationMs,
  });
}
