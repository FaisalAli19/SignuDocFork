import {
  createEndpointResponse,
  listEndpointsResponse,
} from "@/lib/webhooks/endpoint-routes";
import { handleWebhookAccount } from "@/lib/webhooks/admin-route";

// The signed-in account's own webhook endpoints. They get only that
// account's envelopes' events. Administrators manage the install's own
// endpoints at /api/admin/webhooks.
// The signing secret is in the response that creates an endpoint, and
// nowhere else.

export function GET(request: Request) {
  return handleWebhookAccount(request, "webhook_list_failure", async (actor) =>
    listEndpointsResponse(actor.userId),
  );
}

export function POST(request: Request) {
  return handleWebhookAccount(
    request,
    "webhook_create_failure",
    async (actor) => createEndpointResponse(request, actor, actor.userId),
  );
}
