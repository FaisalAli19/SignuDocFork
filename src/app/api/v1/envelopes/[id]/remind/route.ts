import { apiError, apiJson } from "@/lib/api/http";
import { getApiEnvelope } from "@/lib/api/envelopes";
import { handleApi } from "@/lib/api/route";
import { sendManualEnvelopeNudge } from "@/lib/reminders";

type Context = { params: Promise<{ id: string }> };

// Emails a reminder to each signer whose turn it is, under the same limit as
// the reminder button in the web app.
export async function POST(request: Request, context: Context) {
  const { id } = await context.params;

  return handleApi(
    request,
    "write",
    "api_envelope_remind_failure",
    async ({ actor }) => {
      // Someone else's envelope is not found, before anything else is
      // checked: an install without email would otherwise answer 503 for
      // an envelope this key cannot see.
      if (!(await getApiEnvelope(actor.userId, id))) {
        return apiError(404, "not_found", "Envelope not found.");
      }

      await sendManualEnvelopeNudge(actor.userId, id, {
        ipAddress: actor.ipAddress,
        senderEmail: actor.email,
        senderName: actor.name.trim() ? actor.name : actor.email,
        userAgent: actor.userAgent,
      });

      const envelope = await getApiEnvelope(actor.userId, id);

      return envelope
        ? apiJson(envelope)
        : apiError(404, "not_found", "Envelope not found.");
    },
  );
}
