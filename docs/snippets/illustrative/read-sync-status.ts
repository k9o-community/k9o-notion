// Read the sync state of one Notion workspace.
// Needs a caller with the PROJECT_VIEWER role or higher.
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const notion = k9o.extensions.get("notion");

try {
  const state = await notion.sync.status({ query: { workspaceId: "<workspace-id>" } });
  // `recorded: false` means no sync row exists for this workspace; every count is then 0.
  if (!state.recorded) {
    console.log("No sync recorded for this workspace.");
  } else {
    console.log(state.workspace_name, state.page_count, state.database_count, state.database_row_count, state.comment_count);
    for (const t of state.per_event_type) console.log(t.event_type, t.events_consumed, t.last_event_at);
  }
} catch (error) {
  // invalid_request: workspaceId is missing or empty.
  console.log(`Error: ${error instanceof Error ? error.message : error}`);
}
