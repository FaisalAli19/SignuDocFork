import { testEndpointResponse } from "@/lib/webhooks/endpoint-routes";
import { handleWebhookAccount } from "@/lib/webhooks/admin-route";

type RouteContext = { params: Promise<{ id: string }> };

// Sends one webhook.test event now and says how the endpoint answered.
export function POST(request: Request, context: RouteContext) {
  return handleWebhookAccount(
    request,
    "webhook_test_failure",
    async (actor) => {
      const { id } = await context.params;

      return testEndpointResponse(request, actor, actor.userId, id);
    },
  );
}
