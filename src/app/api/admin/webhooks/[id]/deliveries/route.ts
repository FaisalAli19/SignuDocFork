import { endpointDeliveriesResponse } from "@/lib/webhooks/endpoint-routes";
import { handleWebhookAdmin } from "@/lib/webhooks/admin-route";

type RouteContext = { params: Promise<{ id: string }> };

// The last 100 deliveries to one endpoint, newest first.
export function GET(request: Request, context: RouteContext) {
  return handleWebhookAdmin(request, "webhook_log_failure", async () => {
    const { id } = await context.params;

    return endpointDeliveriesResponse(null, id);
  });
}
