# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Append blocks to a Notion page.
curl -X POST "<gateway-url>/@<project-slug>/extensions/notion/api/pages/<page-id>/blocks" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "blocks": [
    {
      "type": "paragraph"
    }
  ]
}'
