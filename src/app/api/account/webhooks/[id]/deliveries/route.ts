import { endpointDeliveriesResponse } from "@/lib/webhooks/endpoint-routes";
import { handleWebhookAccount } from "@/lib/webhooks/admin-route";

type RouteContext = { params: Promise<{ id: string }> };

// The last 100 deliveries to one endpoint, newest first.
export function GET(request: Request, context: RouteContext) {
  return handleWebhookAccount(request, "webhook_log_failure", async (actor) => {
    const { id } = await context.params;

    return endpointDeliveriesResponse(actor.userId, id);
  });
}
