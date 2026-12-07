import { rotateEndpointResponse } from "@/lib/webhooks/endpoint-routes";
import { handleWebhookAdmin } from "@/lib/webhooks/admin-route";

type RouteContext = { params: Promise<{ id: string }> };

// A new signing secret, shown once. The old one keeps signing for a day.
export function POST(request: Request, context: RouteContext) {
  return handleWebhookAdmin(
    request,
    "webhook_rotate_failure",
    async (actor) => {
      const { id } = await context.params;

      return rotateEndpointResponse(actor, null, id);
    },
  );
}
