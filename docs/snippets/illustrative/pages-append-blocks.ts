// Illustrative: shows the shape of the call. Replace the placeholders for your project.
// Append blocks to a Notion page.

import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const notion = k9o.extensions.get("notion");

try {
  const result = await notion.pages.appendBlocks({
    pageId: "<page-id>",
    body: {
      "blocks": [
        {
          "type": "paragraph"
        }
      ]
    },
  });
  console.log(result);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
}
