import { NextResponse } from "next/server";

import {
  AccountBrandingError,
  readAccountBranding,
  saveAccountBranding,
} from "@/lib/account-branding";
import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { logRouteError } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { isHostedMode } from "@/lib/utils/env";

// The signed-in account's own name and color, shown on its own envelopes.
// The account is the session's, never one named in the request. The logo is
// at /api/account/branding/logo.

const noStore = { "cache-control": "private, no-store" };

const EMPTY = { brandColor: null, displayName: null, logoUrl: null };

export async function GET(request: Request) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  return NextResponse.json(
    {
      branding: (await readAccountBranding(sessionResult.user.id)) ?? EMPTY,
    },
    { headers: noStore },
  );
}

export async function PUT(request: Request) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;

  // The hosted service runs under its own name and mark.
  if (isHostedMode()) {
    return NextResponse.json(
      { error: "This site does not use account branding." },
      { headers: noStore, status: 409 },
    );
  }

  const rateLimitResponse = await applyRateLimit({
    category: "account_branding_update",
    key: buildRateLimitKey(["account-branding", session.user.id]),
    limit: 30,
    request,
    userId: session.user.id,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const body: unknown = await request.json().catch(() => null);

  try {
    const branding = await saveAccountBranding(
      session.user.id,
      body as { brandColor: string | null; displayName: string | null },
    );

    return NextResponse.json({ branding }, { headers: noStore });
  } catch (error) {
    if (error instanceof AccountBrandingError) {
      return NextResponse.json(
        { error: error.message },
        { headers: noStore, status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "account_branding_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while saving account branding.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Your branding could not be saved." },
      { headers: noStore, status: 500 },
    );
  }
}
