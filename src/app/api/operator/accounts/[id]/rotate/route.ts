import { rotateAccountCredentials } from "@/lib/operator";
import {
  handleOperatorRequest,
  operatorJson,
  readJsonBody,
} from "@/lib/operator-route";

// New API key and webhook endpoint for an account the operator made. The
// operator's earlier ones stop working. Bearer OPERATOR_API_SECRET.

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return handleOperatorRequest(request, async (client) => {
    const { id } = await params;

    return operatorJson(
      await rotateAccountCredentials(id, await readJsonBody(request), client),
    );
  });
}
