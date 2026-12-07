// Read every row of a Notion database, one page per request.
// Needs a caller with the PROJECT_ADMIN role.
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const notion = k9o.extensions.get("notion");

try {
  let start_cursor: string | undefined;
  do {
    const page = await notion.databases.query({
      databaseId: "<database-id>",
      body: {
        page_size: 50,
        ...(start_cursor !== undefined ? { start_cursor } : {}),
      },
    });
    for (const row of page.rows) console.log(row.id, row.properties);
    start_cursor = page.has_more ? page.next_cursor : undefined;
  } while (start_cursor !== undefined);
} catch (error) {
  // A refused call, for example credential_not_bound or a rate limit, rejects. Nothing was sent to Notion.
  console.log(`Notion call refused: ${error instanceof Error ? error.message : error}`);
}
