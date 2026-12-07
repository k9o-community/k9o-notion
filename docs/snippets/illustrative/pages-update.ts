// Illustrative: shows the shape of the call. Replace the placeholders for your project.
// Update the properties of a Notion page.

import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const notion = k9o.extensions.get("notion");

try {
  const result = await notion.pages.update({
    pageId: "<page-id>",
    body: {
      "properties": {}
    },
  });
  console.log(result);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
}
