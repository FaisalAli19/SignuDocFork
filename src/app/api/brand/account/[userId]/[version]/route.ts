import { readAccountLogo } from "@/lib/account-branding";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { isHostedMode } from "@/lib/utils/env";

// An account's logo. Public: it is in the header of the signing pages for
// that account's envelopes and at the top of the emails about them. The
// address carries the image's version, part of its hash, so it never shows
// anything else and is kept for good. Only the account's current logo is
// served.

const YEAR_SECONDS = 365 * 24 * 60 * 60;

function notFound() {
  return new Response(null, {
    headers: { "cache-control": "public, max-age=60" },
    status: 404,
  });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ userId: string; version: string }> },
) {
  if (isHostedMode()) {
    return notFound();
  }

  const { userId, version } = await params;

  if (!/^[0-9a-f]{16}$/.test(version)) {
    return notFound();
  }

  try {
    const logo = await readAccountLogo(userId, version);

    if (!logo) {
      return notFound();
    }

    return new Response(Buffer.from(logo.bytes), {
      headers: {
        "cache-control": `public, max-age=${YEAR_SECONDS}, s-maxage=${YEAR_SECONDS}, immutable`,
        "content-disposition": "inline",
        "content-length": String(logo.bytes.byteLength),
        // An image and nothing else, whatever is in the file.
        "content-security-policy": "default-src 'none'; sandbox",
        "content-type": logo.contentType,
        "cross-origin-resource-policy": "cross-origin",
        "x-content-type-options": "nosniff",
      },
      status: 200,
    });
  } catch (error) {
    logRouteError(error, {
      category: "brand_logo_read_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while loading an account logo.",
      path: getRequestPathname(request),
    });

    return new Response(null, {
      headers: { "cache-control": "no-store" },
      status: 500,
    });
  }
}
