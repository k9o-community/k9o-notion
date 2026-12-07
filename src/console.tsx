/**
 * notion: Console UI, served as an iframe from the extension's static bundle (`iframe/console/index.html`).
 *
 * One view, chosen from the `route` the Console sends in its host context (the tail after /extensions/<slug>/):
 *   workspaces/:workspace_id/state       -> SyncStateDashboard (Architect + Scout), read-only
 * Connecting and disconnecting Notion (the OAuth flow) belong to the Console, not to this page. This page changes
 * nothing; it shows what the extension has recorded.
 *
 * The look is the Console's (src/ui: tokens, Button, Pill, Panel, Stat, EmptyState). Calls to this extension's API go
 * through the Console (`host.api`), which makes them as the operator; the iframe holds no token.
 */

import { useCallback, useEffect, useState, type FC } from "react";
import { ApiError, type Host } from "./ui/host.ts";
import { Button, EmptyState, Loading, Notice, PageHeader, Panel, Stat } from "./ui/kit.tsx";

export type ConsoleRouteProps = {
  host: Host;
  params: Record<string, string>;
};

type ConsoleRouteMap = Record<string, FC<ConsoleRouteProps>>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

type PerEventTypeState = { event_type: string; events_consumed: number; last_event_at?: number };

/** Mirrors the BFF's `SyncStatusView`. Times are epoch seconds. */
type SyncStateData = {
  workspace_id: string;
  recorded: boolean;
  workspace_name: string;
  installed_at?: number;
  last_polled_at?: number;
  polling_cursor?: string;
  page_count: number;
  database_count: number;
  database_row_count: number;
  comment_count: number;
  per_event_type: PerEventTypeState[];
};

type SyncDashboardState =
  | { status: "loading" }
  | { status: "loaded"; data: SyncStateData }
  | { status: "empty" }
  | { status: "error"; message: string };

export function _fmtEpoch(ts?: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

/** True when the route answered 404: no sync has been recorded, which is a state, not a failure. */
export function _isNoSync(e: unknown): boolean {
  return e instanceof ApiError && e.status === 404;
}

const NO_SYNC_DESCRIPTION = "Nothing has been recorded for this workspace. Its connection and sync details appear here once a sync has run.";

/** True when no workspace id is selected: the page must make no API call and show the empty state. */
export function _needsSelection(id: string | undefined): boolean {
  return !id || id.trim() === "";
}

const num = (n: number): string => n.toLocaleString();

const SyncStateDashboard: FC<ConsoleRouteProps & { initial?: SyncDashboardState }> = ({ host, params, initial }) => {
  const workspaceId = params["workspace_id"] ?? "";
  const [dash, setDash] = useState<SyncDashboardState>(initial ?? { status: "loading" });

  const load = useCallback(async () => {
    if (_needsSelection(workspaceId)) return;
    setDash({ status: "loading" });
    try {
      const r = await host.api<SyncStateData>("GET", `/sync/status?workspaceId=${encodeURIComponent(workspaceId)}`);
      setDash({ status: "loaded", data: r.data });
    } catch (e) {
      setDash(_isNoSync(e) ? { status: "empty" } : { status: "error", message: errorText(e) });
    }
  }, [host, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (_needsSelection(workspaceId)) {
    return (
      <main className="k9o-page">
        <PageHeader title="Connection and sync" />
        <EmptyState title="No workspace selected" description="Open one from the Console to see its connection and sync state." />
      </main>
    );
  }

  const d = dash.status === "loaded" ? dash.data : null;

  return (
    <main className="k9o-page">
      <PageHeader
        title="Connection and sync"
        sub={<>Workspace <code>{workspaceId}</code></>}
        actions={<Button variant="secondary" loading={dash.status === "loading"} onClick={load}>Refresh</Button>}
      />

      {dash.status === "error" && <Notice variant="danger" title="Couldn't load the sync state">{dash.message}</Notice>}
      {dash.status === "loading" && <Loading>Loading sync state…</Loading>}

      {((d && !d.recorded) || dash.status === "empty") && (
        <EmptyState title="No sync recorded yet" description={NO_SYNC_DESCRIPTION} />
      )}

      {d && d.recorded && (
        <>
          <div className="k9o-stats">
            <Stat label="Pages" value={num(d.page_count)} />
            <Stat label="Databases" value={num(d.database_count)} />
            <Stat label="Database rows" value={num(d.database_row_count)} />
            <Stat label="Comments" value={num(d.comment_count)} />
          </div>

          <div className="k9o-stats">
            <Stat text label="Workspace" value={d.workspace_name || <code>{d.workspace_id}</code>} />
            <Stat text label="Connected" value={_fmtEpoch(d.installed_at)} />
            <Stat text label="Last checked" value={_fmtEpoch(d.last_polled_at)} />
            <Stat text label="Changes seen up to" value={d.polling_cursor ? new Date(d.polling_cursor).toLocaleString() : "—"} />
          </div>

          <Panel title="Events by type" description="Changes detected in Notion since the connection was made." flush>
            {d.per_event_type.length === 0 ? (
              <EmptyState title="No events yet" description="Events appear here after the first sync cycle." />
            ) : (
              <table className="k9o-table">
                <thead>
                  <tr>
                    <th scope="col">Event type</th>
                    <th scope="col" className="k9o-num">Events</th>
                    <th scope="col">Last event</th>
                  </tr>
                </thead>
                <tbody>
                  {d.per_event_type.map((r) => (
                    <tr key={r.event_type}>
                      <td className="k9o-primary"><code>{r.event_type}</code></td>
                      <td className="k9o-num">{num(r.events_consumed)}</td>
                      <td className="k9o-meta">{_fmtEpoch(r.last_event_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>
        </>
      )}
    </main>
  );
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const CONSOLE_ROUTES_MAP: ConsoleRouteMap = {
  "/extensions-admin/notion/workspaces/:workspace_id/state": SyncStateDashboard,
};

export type ResolvedRoute = { view: "state"; params: Record<string, string> };

const STATE_ROUTE = /^workspaces\/([^/]+)\/state$/;

/**
 * Picks the view from the host's route string (leading and trailing slashes ignored). The only page this iframe serves
 * is the sync state; an empty or unknown route shows it too (with no workspace id), because the Console owns the install flow.
 */
export function resolveRoute(route: string | undefined): ResolvedRoute {
  const clean = (route ?? "").replace(/^\/+|\/+$/g, "");
  const m = STATE_ROUTE.exec(clean);
  if (m) {
    try {
      return { view: "state", params: { workspace_id: decodeURIComponent(m[1] ?? "") } };
    } catch {
      /* malformed escape: fall through to the default */
    }
  }
  return { view: "state", params: {} };
}

export { SyncStateDashboard };
export type { SyncStateData, PerEventTypeState };
