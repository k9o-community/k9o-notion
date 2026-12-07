# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Update the properties of a Notion page.
curl -X POST "<gateway-url>/@<project-slug>/extensions/notion/api/pages/<page-id>/update" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "properties": {}
}'
