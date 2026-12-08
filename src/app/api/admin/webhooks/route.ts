import {
  createEndpointResponse,
  listEndpointsResponse,
} from "@/lib/webhooks/endpoint-routes";
import { handleWebhookAdmin } from "@/lib/webhooks/admin-route";

// Webhook endpoints for the whole install. Administrators only. They get
// every envelope's events.
// The signing secret is in the response that creates an endpoint, and
// nowhere else.

export function GET(request: Request) {
  return handleWebhookAdmin(request, "webhook_list_failure", async () =>
    listEndpointsResponse(null),
  );
}

export function POST(request: Request) {
  return handleWebhookAdmin(request, "webhook_create_failure", async (actor) =>
    createEndpointResponse(request, actor, null),
  );
}
