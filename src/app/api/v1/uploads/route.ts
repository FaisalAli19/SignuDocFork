import { MAX_JSON_BODY_BYTES, readBodyWithin } from "@/lib/api/body";
import { apiError, apiJson, bodyTooLarge } from "@/lib/api/http";
import { applyAccountLimit, handleApi } from "@/lib/api/route";
import { issueApiUpload } from "@/lib/api/uploads";
import { UploadSizeError } from "@/lib/services/storage/s3-presign";
import { supportsDirectUploads } from "@/lib/services/storage";

// A signed URL for uploading one large PDF straight to storage, for files
// over the 4.5 MB a request to the app can carry. The body may give the
// PDF's size, {"size": <bytes>}; installs on S3 storage require it, because
// the size is signed into the URL.
export async function POST(request: Request) {
  return handleApi(request, "write", "api_upload_failure", async (context) => {
    if (!supportsDirectUploads()) {
      return apiError(
        404,
        "not_found",
        "This install keeps files on its own disk, so send the PDF in the create request instead.",
      );
    }

    const raw = await readBodyWithin(request, MAX_JSON_BODY_BYTES);

    if (!raw) {
      return bodyTooLarge();
    }

    const text = new TextDecoder().decode(raw);
    let body: unknown = {};

    if (text.trim()) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        return apiError(400, "invalid_request", "The body is not valid JSON.");
      }
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return apiError(
        400,
        "invalid_request",
        'The body must be a JSON object, such as {"size": 5242880}.',
      );
    }

    const size = (body as { size?: unknown }).size;

    if (size !== undefined && typeof size !== "number") {
      return apiError(
        400,
        "invalid_request",
        "size must be the PDF's size in bytes.",
      );
    }

    const limited = await applyAccountLimit(context, {
      key: "api-upload",
      limit: 60,
      windowMs: 10 * 60 * 1000,
    });

    if (limited) {
      return limited;
    }

    try {
      return apiJson(await issueApiUpload(context.actor.userId, { size }), {
        status: 201,
      });
    } catch (error) {
      if (error instanceof UploadSizeError) {
        return apiError(400, "invalid_request", error.message);
      }

      throw error;
    }
  });
}
