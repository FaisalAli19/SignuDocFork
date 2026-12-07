import { normalizeBrandColor } from "./brand-color.ts";
import type { ResolvedSettings } from "./settings.ts";

// What an install calls itself.
//
// A neutral install (the default) carries the name of the organization that
// runs it, links to that organization's own terms and privacy policy, and
// says "Powered by SignuDoc" in the footer. Hosted mode (HOSTED_MODE=1) is
// SignuDoc run as a public service: its own name, landing page and legal
// pages. An install's own logo and color are not used there.

export const SIGNUDOC_NAME = "SignuDoc";
// The project's home is its repository. There is no SignuDoc-run site that
// an install should send its visitors to, and no address there to write to.
export const SIGNUDOC_URL = "https://github.com/NYLLON-SOFTWARE/SignuDoc";

/** Where the install's logo is served. Public: it is shown to signers. */
export const BRAND_LOGO_PATH = "/api/brand/logo";

/** The largest logo an install can upload. */
export const MAX_LOGO_BYTES = 512 * 1024;

export const LOGO_CONTENT_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;

export type LogoContentType = (typeof LOGO_CONTENT_TYPES)[number];

export function buildBrandLogoPath(version: string): string {
  return `${BRAND_LOGO_PATH}?v=${encodeURIComponent(version)}`;
}

export type Branding = {
  /** The install's own color as "#rrggbb", or null for the default violet. */
  brandColor: string | null;
  /** Where "Contact" should point: a page on this site, or null. */
  contactUrl: string | null;
  /**
   * Who emails about an envelope come from, when the account that owns it
   * has a name of its own: that name over the install's address, with
   * replies going to the account. Null sends as the install. Never given
   * to a page: see publicBranding.
   */
  emailSender: { name: string; replyTo: string | null } | null;
  hosted: boolean;
  /**
   * The install's logo, as a path on this site, or null when it has none.
   * The path changes whenever the logo does, so it can be cached for good.
   */
  logoUrl: string | null;
  /** The organization's name, when one has been set. */
  organizationName: string | null;
  privacyUrl: string | null;
  /** The name shown in the header, in page titles and in emails. */
  productName: string;
  /** False when new accounts are not being accepted at all. */
  signupAvailable: boolean;
  supportAddress: string | null;
  termsUrl: string | null;
};

/** SignuDoc under its own name. Also what a page shows before it knows better. */
export const HOSTED_BRANDING: Branding = {
  brandColor: null,
  contactUrl: "/contact",
  emailSender: null,
  hosted: true,
  logoUrl: null,
  organizationName: null,
  privacyUrl: "/privacy",
  productName: SIGNUDOC_NAME,
  signupAvailable: true,
  supportAddress: null,
  termsUrl: "/terms",
};

/**
 * An account's own name, logo and color, laid over the install's on that
 * account's envelopes. A null value keeps the install's.
 */
export type AccountBrandingOverride = {
  brandColor: string | null;
  displayName: string | null;
  logoUrl: string | null;
  /** Where replies to emails about the account's envelopes go. */
  replyTo?: string | null;
};

export function buildBranding(
  settings: ResolvedSettings,
  account: AccountBrandingOverride | null = null,
): Branding {
  const signupAvailable =
    settings.signupMode === "open" ||
    (settings.signupMode === "domains" &&
      settings.allowedEmailDomains.length > 0);

  if (settings.hosted) {
    return {
      ...HOSTED_BRANDING,
      signupAvailable,
      supportAddress: settings.supportAddress,
    };
  }

  const installName = settings.organizationName?.trim() || null;
  const requestedName = account?.displayName?.trim() || null;
  // A name the install (or SignuDoc) goes by is never an account's, even
  // one saved before the install took it.
  const accountName =
    requestedName && !isReservedDisplayName(requestedName, installName)
      ? requestedName
      : null;
  const organizationName = accountName ?? installName;
  const installLogoUrl =
    settings.logoVersion === null
      ? null
      : buildBrandLogoPath(settings.logoVersion);

  return {
    brandColor:
      normalizeBrandColor(account?.brandColor) ??
      normalizeBrandColor(settings.brandColor),
    contactUrl: null,
    emailSender: accountName
      ? { name: accountName, replyTo: account?.replyTo?.trim() || null }
      : null,
    hosted: false,
    logoUrl: account?.logoUrl ?? installLogoUrl,
    organizationName,
    privacyUrl: settings.privacyUrl,
    productName: organizationName ?? SIGNUDOC_NAME,
    signupAvailable,
    supportAddress: settings.supportAddress,
    termsUrl: settings.termsUrl,
  };
}

function foldName(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Whether an account's name is one the install itself goes by: its own
 * name, or SignuDoc's. Case, spacing and compatibility forms are ignored.
 */
export function isReservedDisplayName(
  name: string,
  installName: string | null,
): boolean {
  const folded = foldName(name);

  return (
    folded === foldName(SIGNUDOC_NAME) ||
    (installName !== null && folded === foldName(installName))
  );
}

/** Branding as a page may have it: without the account's email address. */
export function publicBranding(branding: Branding): Branding {
  return branding.emailSender ? { ...branding, emailSender: null } : branding;
}

/**
 * The From name and Reply-To for an email about an envelope whose owner has
 * a name of its own, to spread into the message. Nothing otherwise, so the
 * install's sender and support address are used as before.
 */
export function accountSenderFields(branding: Branding): {
  fromName?: string;
  replyTo?: string;
} {
  if (!branding.emailSender) {
    return {};
  }

  return {
    fromName: branding.emailSender.name,
    ...(branding.emailSender.replyTo
      ? { replyTo: branding.emailSender.replyTo }
      : {}),
  };
}
