# Illustrative: shows the shape of the call. Replace the placeholders for your project.
# Create a page in a Notion database.
# Needs a caller with the PROJECT_ADMIN role.
curl -X POST "<gateway-url>/@<project-slug>/extensions/notion/api/pages" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "parent_database_id": "<database-id>",
    "properties": {
      "Name": { "title": [ { "text": { "content": "Weekly notes" } } ] },
      "Done": { "checkbox": false }
    },
    "children": [
      { "type": "paragraph", "paragraph": { "rich_text": [ { "text": { "content": "Agenda" } } ] } }
    ]
  }'
