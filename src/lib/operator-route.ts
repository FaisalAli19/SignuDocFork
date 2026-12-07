import { NextResponse } from "next/server";

import { OperatorError, checkOperatorSecret } from "./operator.ts";
import { logRouteError } from "./security/logging.ts";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "./security/route-controls.ts";
import {
  getClientIpAddress,
  getRequestPathname,
  getRequestUserAgent,
} from "./security/request.ts";
import { getEnv } from "./utils/env.ts";

// What both operator routes do around their work: they do not exist
// without OPERATOR_API_SECRET, every call is counted per address (so the
// secret cannot be guessed at speed), and the secret is checked before
// anything else is read.

const noStore = { "cache-control": "no-store" };

/** Calls from one address in a window, right secret or wrong. */
export const OPERATOR_REQUESTS_PER_ADDRESS = 60;
const WINDOW_MS = 10 * 60 * 1000;

export type OperatorClient = {
  ipAddress: string | null;
  userAgent: string | null;
};

export async function handleOperatorRequest(
  request: Request,
  work: (client: OperatorClient) => Promise<Response>,
): Promise<Response> {
  const secret = getEnv().internal.operatorApiSecret;

  if (!secret) {
    return new Response(null, { headers: noStore, status: 404 });
  }

  const ipAddress = getClientIpAddress(request.headers);
  const limited = await applyRateLimit({
    category: "operator_request",
    key: buildRateLimitKey(["operator", ipAddress ?? "unknown"]),
    limit: OPERATOR_REQUESTS_PER_ADDRESS,
    request,
    windowMs: WINDOW_MS,
  });

  if (limited) {
    return limited;
  }

  if (!checkOperatorSecret(request.headers.get("authorization"), secret)) {
    return NextResponse.json(
      { error: "Unauthorized." },
      { headers: noStore, status: 401 },
    );
  }

  try {
    return await work({
      ipAddress,
      userAgent: getRequestUserAgent(request.headers),
    });
  } catch (error) {
    if (error instanceof OperatorError) {
      return NextResponse.json(
        { error: error.message },
        { headers: noStore, status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "operator_failure",
      ipAddress,
      message: "Unexpected failure in an operator call.",
      path: getRequestPathname(request),
    });

    return NextResponse.json(
      { error: "Something went wrong." },
      { headers: noStore, status: 500 },
    );
  }
}

/** The request's JSON body, or null for none or for one that does not parse. */
export async function readJsonBody(request: Request): Promise<unknown> {
  return request.json().catch(() => null);
}

export function operatorJson(body: unknown, status = 200) {
  return NextResponse.json(body, { headers: noStore, status });
}
