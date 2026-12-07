# Illustrative: shows the shape of the call. Replace the placeholders for your project.
# Read one page of rows from a Notion database. To read the next page, send the same request with start_cursor set to the next_cursor of the answer.
# Needs a caller with the PROJECT_ADMIN role.
curl -X POST "<gateway-url>/@<project-slug>/extensions/notion/api/databases/<database-id>/query" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{ "page_size": 50 }'
