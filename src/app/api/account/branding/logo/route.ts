import { NextResponse } from "next/server";

import {
  buildAccountLogoPath,
  removeAccountLogo,
  saveAccountLogo,
} from "@/lib/account-branding";
import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { BrandLogoError, MAX_LOGO_BYTES } from "@/lib/brand-logo";
import { logRouteError } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { isHostedMode } from "@/lib/utils/env";
import { readLimitedBody } from "@/lib/utils/limited-body";

// The signed-in account's own logo, shown on its own envelopes. Checked
// exactly as the install's logo is. The image is the request body itself.

const noStore = { "cache-control": "private, no-store" };

const TOO_LARGE_MESSAGE = "The logo must be 512 KB or smaller.";

async function authorize(request: Request) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  if (isHostedMode()) {
    return NextResponse.json(
      { error: "This site does not use account branding." },
      { headers: noStore, status: 409 },
    );
  }

  const rateLimitResponse = await applyRateLimit({
    category: "account_logo_update",
    key: buildRateLimitKey(["account-logo", sessionResult.user.id]),
    limit: 30,
    request,
    userId: sessionResult.user.id,
    windowMs: 10 * 60 * 1000,
  });

  return rateLimitResponse ?? sessionResult;
}

export async function PUT(request: Request) {
  const session = await authorize(request);

  if (session instanceof Response) {
    return session;
  }

  const declaredLength = Number(request.headers.get("content-length") ?? "0");

  if (Number.isFinite(declaredLength) && declaredLength > MAX_LOGO_BYTES) {
    return NextResponse.json(
      { error: TOO_LARGE_MESSAGE },
      { headers: noStore, status: 413 },
    );
  }

  try {
    const body = await readLimitedBody(request, MAX_LOGO_BYTES);

    if (!body) {
      return NextResponse.json(
        { error: TOO_LARGE_MESSAGE },
        { headers: noStore, status: 413 },
      );
    }

    const version = await saveAccountLogo(session.user.id, body);

    return NextResponse.json(
      { logoUrl: buildAccountLogoPath(session.user.id, version) },
      { headers: noStore },
    );
  } catch (error) {
    if (error instanceof BrandLogoError) {
      return NextResponse.json(
        { error: error.message },
        { headers: noStore, status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "account_logo_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while saving an account logo.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "The logo could not be saved." },
      { headers: noStore, status: 500 },
    );
  }
}

export async function DELETE(request: Request) {
  const session = await authorize(request);

  if (session instanceof Response) {
    return session;
  }

  try {
    await removeAccountLogo(session.user.id);

    return NextResponse.json({ logoUrl: null }, { headers: noStore });
  } catch (error) {
    logRouteError(error, {
      category: "account_logo_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while removing an account logo.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "The logo could not be removed." },
      { headers: noStore, status: 500 },
    );
  }
}
