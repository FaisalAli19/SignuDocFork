import { createHash } from "node:crypto";

import { checkLogoUpload, type LogoContentType } from "./brand-logo.ts";
import { normalizeBrandColor } from "./brand-color.ts";
import { buildBranding, type Branding } from "./branding.ts";
import { getDb, queryOne, type DbExecutor } from "./db/connection.ts";
import { hashOpaqueToken } from "./services/opaque-tokens.ts";
import {
  createStorageService,
  StorageObjectNotFoundError,
  type StorageService,
} from "./services/storage.ts";
import {
  getSettings,
  readStoredSettings,
  type ResolvedSettings,
} from "./settings.ts";

// An account's own name, logo and color.
//
// Several organizations can send from one install, each from its own
// account. Each can set the name, logo and color its signers see: on the
// signing pages for its envelopes, in the emails about them (the name goes
// in From, replies go to the account) and in the seal on the signed PDF.
// Whatever an account leaves unset is the install's. The hosted service
// keeps its own name and mark, as it does for an install's.
//
// An account changes only its own: every function here takes the account
// from the caller, and the routes take it from the session, never from the
// request.

export type AccountBranding = {
  brandColor: string | null;
  displayName: string | null;
  logoUrl: string | null;
};

export type AccountLogo = {
  bytes: Uint8Array;
  contentType: LogoContentType;
};

export class AccountBrandingError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "AccountBrandingError";
  }
}

export const MAX_ACCOUNT_DISPLAY_NAME_LENGTH = 120;

const BRAND_COLOR_MESSAGE =
  "Enter a color as six letters and digits, such as #1a73e8";
const DISPLAY_NAME_MESSAGE = `Enter a name of ${String(MAX_ACCOUNT_DISPLAY_NAME_LENGTH)} characters or fewer`;

/** Where an account's logo is served. Public: signers see it. */
export function buildAccountLogoPath(userId: string, version: string): string {
  return `/api/brand/account/${encodeURIComponent(userId)}/${encodeURIComponent(version)}`;
}

/** Where an account's logo is kept in file storage. */
export function accountLogoKey(userId: string, version: string): string {
  return `account-branding/${userId}/${version}`;
}

function blankToNull(value: unknown): unknown {
  return typeof value === "string" && value.trim().length === 0 ? null : value;
}

/**
 * The name and color as an account sent them, tidied. Empty or left out
 * means the install's. Throws with the message the form shows.
 */
export function parseAccountBrandingInput(
  input: unknown,
  { installName = null }: { installName?: string | null } = {},
): {
  brandColor: string | null;
  displayName: string | null;
} {
  const body =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? (input as { brandColor?: unknown; displayName?: unknown })
      : {};
  const rawColor = blankToNull(body.brandColor) ?? null;
  const rawName = blankToNull(body.displayName) ?? null;
  let brandColor: string | null = null;
  let displayName: string | null = null;

  if (rawColor !== null) {
    brandColor = normalizeBrandColor(rawColor);

    if (!brandColor) {
      throw new AccountBrandingError(BRAND_COLOR_MESSAGE);
    }
  }

  if (rawName !== null) {
    if (typeof rawName !== "string") {
      throw new AccountBrandingError(DISPLAY_NAME_MESSAGE);
    }

    displayName = rawName.trim().replace(/\s+/g, " ");

    if (displayName.length > MAX_ACCOUNT_DISPLAY_NAME_LENGTH) {
      throw new AccountBrandingError(DISPLAY_NAME_MESSAGE);
    }

    // Signers would take an account under the site's own name for the site.
    if (installName && sameName(displayName, installName)) {
      throw new AccountBrandingError(
        "Choose a name other than the site's own name.",
      );
    }
  }

  return { brandColor, displayName };
}

function sameName(first: string, second: string): boolean {
  const fold = (value: string) =>
    value.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();

  return fold(first) === fold(second);
}

type BrandingRow = {
  brand_color: string | null;
  display_name: string | null;
  email?: string | null;
  logo_content_type: LogoContentType | null;
  logo_key: string | null;
  logo_version: string | null;
  user_id: string;
};

function toAccountBranding(row: BrandingRow): AccountBranding {
  return {
    brandColor: normalizeBrandColor(row.brand_color),
    displayName: row.display_name?.trim() || null,
    logoUrl:
      row.logo_key && row.logo_version
        ? buildAccountLogoPath(row.user_id, row.logo_version)
        : null,
  };
}

/** The account's own branding, or null when it has set none. */
export async function readAccountBranding(
  userId: string,
  database: DbExecutor = getDb(),
): Promise<AccountBranding | null> {
  const row = await queryOne<BrandingRow>(
    database,
    `
      select user_id, display_name, brand_color, logo_key,
        logo_content_type, logo_version
      from public.account_branding
      where user_id = $1
    `,
    [userId],
  );

  return row ? toAccountBranding(row) : null;
}

/** Saves the account's name and color. The logo is left as it is. */
export async function saveAccountBranding(
  userId: string,
  input: { brandColor: string | null; displayName: string | null },
  database: DbExecutor = getDb(),
  now = Math.floor(Date.now() / 1000),
): Promise<AccountBranding> {
  // The hosted service's name is fixed and not stored; an install's is.
  const parsed = parseAccountBrandingInput(input, {
    installName: (await readStoredSettings(database))?.organizationName ?? null,
  });
  const row = await queryOne<BrandingRow>(
    database,
    `
      insert into public.account_branding (
        user_id, display_name, brand_color, updated_at
      )
      values ($1, $2, $3, $4)
      on conflict (user_id) do update set
        display_name = excluded.display_name,
        brand_color = excluded.brand_color,
        updated_at = excluded.updated_at
      returning user_id, display_name, brand_color, logo_key,
        logo_content_type, logo_version
    `,
    [userId, parsed.displayName, parsed.brandColor, now],
  );

  return toAccountBranding(row!);
}

type LogoOptions = {
  database?: DbExecutor;
  storage?: StorageService;
};

async function deleteQuietly(storage: StorageService, key: string | null) {
  if (!key) {
    return;
  }

  // A file left behind is only wasted space; the account's logo is already
  // the new one (or none).
  await storage.deleteObject(key).catch(() => undefined);
}

/**
 * Stores the account's logo, replacing any it had, and returns its version.
 * Checked exactly as the install's logo is, with the same messages.
 */
export async function saveAccountLogo(
  userId: string,
  bytes: Uint8Array,
  {
    database = getDb(),
    storage = createStorageService(),
    now = Math.floor(Date.now() / 1000),
  }: LogoOptions & { now?: number } = {},
): Promise<string> {
  const contentType = checkLogoUpload(bytes);
  const version = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const key = accountLogoKey(userId, version);

  await storage.putObject({ body: bytes, contentType, key });

  const previous = await queryOne<{ logo_key: string | null }>(
    database,
    `select logo_key from public.account_branding where user_id = $1`,
    [userId],
  );

  await database.query(
    `
      insert into public.account_branding (
        user_id, logo_key, logo_content_type, logo_version, updated_at
      )
      values ($1, $2, $3, $4, $5)
      on conflict (user_id) do update set
        logo_key = excluded.logo_key,
        logo_content_type = excluded.logo_content_type,
        logo_version = excluded.logo_version,
        updated_at = excluded.updated_at
    `,
    [userId, key, contentType, version, now],
  );

  if (previous?.logo_key && previous.logo_key !== key) {
    await deleteQuietly(storage, previous.logo_key);
  }

  return version;
}

/** Removes the account's logo. Nothing happens when it has none. */
export async function removeAccountLogo(
  userId: string,
  {
    database = getDb(),
    storage = createStorageService(),
    now = Math.floor(Date.now() / 1000),
  }: LogoOptions & { now?: number } = {},
): Promise<void> {
  const previous = await queryOne<{ logo_key: string | null }>(
    database,
    `
      update public.account_branding current_row
      set logo_key = null, logo_content_type = null, logo_version = null,
        updated_at = $2
      from public.account_branding previous_row
      where current_row.user_id = $1
        and previous_row.user_id = current_row.user_id
      returning previous_row.logo_key
    `,
    [userId, now],
  );

  await deleteQuietly(storage, previous?.logo_key ?? null);
}

/**
 * The account's logo at this version, or null when the account has no logo
 * or another one now. Only the current version is served.
 */
export async function readAccountLogo(
  userId: string,
  version: string,
  { database = getDb(), storage = createStorageService() }: LogoOptions = {},
): Promise<AccountLogo | null> {
  const row = await queryOne<BrandingRow>(
    database,
    `
      select user_id, display_name, brand_color, logo_key,
        logo_content_type, logo_version
      from public.account_branding
      where user_id = $1 and logo_version = $2
    `,
    [userId, version],
  );

  if (!row?.logo_key || !row.logo_content_type) {
    return null;
  }

  try {
    const object = await storage.getObject(row.logo_key);

    return { bytes: object.body, contentType: row.logo_content_type };
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) {
      return null;
    }

    throw error;
  }
}

/**
 * What an envelope shows: its owner's branding over the install's. Replies
 * to the emails go to the owner's address when the owner has a name of its
 * own.
 */
export async function brandingForEnvelopeOwner(
  envelopeOwnerId: string,
  settings: ResolvedSettings,
  database: DbExecutor = getDb(),
): Promise<Branding> {
  const row = await queryOne<BrandingRow>(
    database,
    `
      select b.user_id, b.display_name, b.brand_color, b.logo_key,
        b.logo_content_type, b.logo_version, u.email
      from public.account_branding b
      join public."user" u on u.id = b.user_id
      where b.user_id = $1
    `,
    [envelopeOwnerId],
  );

  return buildBranding(
    settings,
    row ? { ...toAccountBranding(row), replyTo: row.email ?? null } : null,
  );
}

/** brandingForEnvelopeOwner with the install's current settings. */
export async function getOwnerBranding(
  envelopeOwnerId: string,
  database: DbExecutor = getDb(),
): Promise<Branding> {
  return brandingForEnvelopeOwner(
    envelopeOwnerId,
    await getSettings(),
    database,
  );
}

/** The branding of the account that owns this envelope. */
export async function brandingForEnvelope(
  envelopeId: string,
  settings?: ResolvedSettings,
  database: DbExecutor = getDb(),
): Promise<Branding> {
  const resolved = settings ?? (await getSettings());
  const row = await queryOne<{ user_id: string }>(
    database,
    `select user_id from envelopes where id = $1`,
    [envelopeId],
  );

  return row
    ? brandingForEnvelopeOwner(row.user_id, resolved, database)
    : buildBranding(resolved);
}

/**
 * The branding for a signing link, live or already used: the envelope
 * owner's. The install's for a link that leads nowhere, so a page for a
 * bad link says no more than it did.
 */
export async function brandingForSigningToken(
  token: string,
  settings?: ResolvedSettings,
  database: DbExecutor = getDb(),
): Promise<Branding> {
  const resolved = settings ?? (await getSettings());
  const tokenHash = hashOpaqueToken(token);
  const row = await queryOne<{ user_id: string }>(
    database,
    `
      select e.user_id
      from signers s
      join envelopes e on e.id = s.envelope_id
      where s.signing_token_hash = $1 or s.spent_signing_token_hash = $1
      limit 1
    `,
    [tokenHash],
  );

  return row
    ? brandingForEnvelopeOwner(row.user_id, resolved, database)
    : buildBranding(resolved);
}
