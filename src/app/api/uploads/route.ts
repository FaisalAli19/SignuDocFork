import { NextResponse } from "next/server";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { logRouteError } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import {
  authorizeDirectUpload,
  authorizeS3DirectUpload,
  DirectUploadRequestError,
} from "@/lib/services/direct-upload";
import {
  resolveStorageDriver,
  supportsDirectUploads,
} from "@/lib/services/storage";

// Hands the browser a short-lived signed URL for sending one PDF straight to
// storage. On Vercel Blob it is called by the Blob SDK from the upload page;
// on S3 storage by the upload page itself. Never by hand.
export async function POST(request: Request) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const rateLimitResponse = await applyRateLimit({
    category: "direct_upload_authorize",
    key: buildRateLimitKey(["direct-upload", session.user.id]),
    limit: 30,
    request,
    userId: session.user.id,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  if (!supportsDirectUploads()) {
    return NextResponse.json(
      { error: "Direct uploads are not available on this install." },
      { status: 404 },
    );
  }

  try {
    const body = await request.json().catch(() => null);

    return NextResponse.json(
      resolveStorageDriver() === "s3"
        ? await authorizeS3DirectUpload({ body, userId: session.user.id })
        : await authorizeDirectUpload({
            body,
            request,
            userId: session.user.id,
          }),
    );
  } catch (error) {
    if (error instanceof DirectUploadRequestError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    logRouteError(error, {
      category: "direct_upload_authorize_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while authorizing a direct upload.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to start the upload." },
      { status: 500 },
    );
  }
}
