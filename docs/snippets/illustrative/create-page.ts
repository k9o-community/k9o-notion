// Create a page in a Notion database.
// Needs a caller with the PROJECT_ADMIN role.
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const notion = k9o.extensions.get("notion");

try {
  const page = await notion.pages.create({
    body: {
      parent_database_id: "<database-id>",
      properties: {
        Name: { title: [{ text: { content: "Weekly notes" } }] },
        Done: { checkbox: false },
      },
      children: [{ type: "paragraph", paragraph: { rich_text: [{ text: { content: "Agenda" } }] } }],
    },
  });
  console.log(page.id, page.url);
} catch (error) {
  // A property or type the extension does not accept rejects before anything is sent to Notion.
  console.log(`Notion call refused: ${error instanceof Error ? error.message : error}`);
}
