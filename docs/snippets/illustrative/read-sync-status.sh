# Illustrative: shows the shape of the call. Replace the placeholders for your project.
# Read the sync state of one Notion workspace.
# Needs a caller with the PROJECT_VIEWER role or higher.
curl -X GET "<gateway-url>/@<project-slug>/extensions/notion/api/sync/status?workspaceId=<workspace-id>" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Accept: application/json"
