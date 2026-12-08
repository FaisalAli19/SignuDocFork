// How a message an email provider turned away for rate is tried again. Shared
// by every driver, so each gives up after the same number of tries.

/** How often a message turned away for rate is tried again. */
export const RATE_LIMIT_RETRIES = 3;
const DEFAULT_RATE_LIMIT_WAIT_MS = 1_000;
const MAX_RATE_LIMIT_WAIT_MS = 5_000;

/** The wait a Retry-After header names, a second without one, never long. */
export function rateLimitWaitMs(retryAfter: string | null | undefined): number {
  const seconds = Number(retryAfter);

  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000, MAX_RATE_LIMIT_WAIT_MS)
    : DEFAULT_RATE_LIMIT_WAIT_MS;
}

export function waitFor(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}
