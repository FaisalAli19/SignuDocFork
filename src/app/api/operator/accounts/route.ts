import { provisionAccount } from "@/lib/operator";
import {
  handleOperatorRequest,
  operatorJson,
  readJsonBody,
} from "@/lib/operator-route";

// Makes an account for the operator, with an API key that acts as it and a
// webhook endpoint for its events. The same email again gives the same
// account new credentials. Bearer OPERATOR_API_SECRET; absent without it.

export async function POST(request: Request) {
  return handleOperatorRequest(request, async (client) =>
    operatorJson(
      await provisionAccount(await readJsonBody(request), client),
      201,
    ),
  );
}
