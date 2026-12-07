import {
  deleteEndpointResponse,
  updateEndpointResponse,
} from "@/lib/webhooks/endpoint-routes";
import { handleWebhookAccount } from "@/lib/webhooks/admin-route";

type RouteContext = { params: Promise<{ id: string }> };

// Changes or removes one webhook endpoint.

export function PATCH(request: Request, context: RouteContext) {
  return handleWebhookAccount(
    request,
    "webhook_update_failure",
    async (actor) => {
      const { id } = await context.params;

      return updateEndpointResponse(request, actor, actor.userId, id);
    },
  );
}

export function DELETE(request: Request, context: RouteContext) {
  return handleWebhookAccount(
    request,
    "webhook_delete_failure",
    async (actor) => {
      const { id } = await context.params;

      return deleteEndpointResponse(actor, actor.userId, id);
    },
  );
}
