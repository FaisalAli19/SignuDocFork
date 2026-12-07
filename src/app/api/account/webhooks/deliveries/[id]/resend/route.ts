import { resendDeliveryResponse } from "@/lib/webhooks/endpoint-routes";
import { handleWebhookAccount } from "@/lib/webhooks/admin-route";

type RouteContext = { params: Promise<{ id: string }> };

// "Send again": the delivery goes back in line with a full set of tries,
// and is sent right after this response.
export function POST(request: Request, context: RouteContext) {
  return handleWebhookAccount(
    request,
    "webhook_resend_failure",
    async (actor) => {
      const { id } = await context.params;

      return resendDeliveryResponse(actor.userId, id);
    },
  );
}
