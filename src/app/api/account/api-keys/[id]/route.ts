import { NextResponse } from "next/server";

import { listApiKeysForAccount, revokeApiKeyForAccount } from "@/lib/api-keys";
import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { logRouteError } from "@/lib/security/logging";
import {
  getClientIpAddress,
  getRequestPathname,
  getRequestUserAgent,
} from "@/lib/security/request";

const noStore = { "cache-control": "private, no-store" };

type ApiKeyRouteContext = {
  params: Promise<{ id: string }>;
};

// Revokes one of the signed-in account's own keys. It stops working at once
// and cannot be turned back on. Someone else's key is "not found", the same
// as a key that does not exist.
export async function DELETE(request: Request, context: ApiKeyRouteContext) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const { id } = await context.params;

  try {
    const revoked = await revokeApiKeyForAccount(
      {
        email: session.user.email,
        ipAddress: getClientIpAddress(request.headers),
        userAgent: getRequestUserAgent(request.headers),
        userId: session.user.id,
      },
      id,
    );

    if (!revoked) {
      return NextResponse.json(
        { error: "That key no longer exists." },
        { headers: noStore, status: 404 },
      );
    }

    // The key as it is now, for the list to show as revoked.
    const key = (await listApiKeysForAccount(session.user.id)).find(
      (listed) => listed.id === id,
    );

    return NextResponse.json({ key }, { headers: noStore });
  } catch (error) {
    logRouteError(error, {
      category: "api_key_revoke_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while revoking an API key.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "The key could not be revoked." },
      { headers: noStore, status: 500 },
    );
  }
}
