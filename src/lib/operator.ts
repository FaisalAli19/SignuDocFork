import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

import {
  AccountBrandingError,
  saveAccountBranding,
} from "./account-branding.ts";
import {
  ApiKeyError,
  createApiKey,
  listApiKeysForAccount,
  revokeApiKeyForAccount,
} from "./api-keys.ts";
import { normalizeBrandColor } from "./brand-color.ts";
import {
  getDb,
  queryOne,
  withTransaction,
  type DbPool,
} from "./db/connection.ts";
import { emailSchema, nameSchema } from "./schemas/common.ts";
import { createEmailService, type EmailService } from "./services/email.ts";
import { withUserEmailLegalFooter } from "./services/email-legal-footer.ts";
import { requireConfigValue } from "./services/service-config.ts";
import { recordSystemAuditEvent } from "./services/system-audit.ts";
import { getBranding } from "./settings.ts";
import { escapeHtml } from "./utils/html.ts";
import { getEnv, type EnvSource } from "./utils/env.ts";
import {
  WebhookEndpointError,
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  listWebhookEndpoints,
} from "./webhooks/endpoints.ts";
import { webhookEventTypes, type WebhookEventType } from "./webhooks/events.ts";
import { WebhookUrlError, parseWebhookUrl } from "./webhooks/safe-post.ts";

// Accounts made by an operator: one outside system that runs this install
// for others, such as a platform whose customers send documents from it.
//
// With OPERATOR_API_SECRET set, the operator makes an account in one call:
// the account itself (verified, never an administrator, whatever the
// sign-up rules), an API key that acts as it, and a webhook endpoint that
// gets its events. The person is emailed a link to set their own password.
// Calling again for the same email address gives the same account new
// credentials, as does the rotate call; the operator's earlier key and
// endpoint stop working. Only accounts the operator made itself
// (operator_accounts) are ever given credentials: an address that already
// has an account someone else made is refused.
//
// The operator's key and endpoint are the ones named "Operator". Anything
// the account makes for itself is left alone.

export const OPERATOR_KEY_NAME = "Operator";
export const OPERATOR_WEBHOOK_DESCRIPTION = "Operator";
export const OPERATOR_WEBHOOK_EVENTS: readonly WebhookEventType[] =
  webhookEventTypes;

/** How long the emailed set-password link works. */
export const SET_PASSWORD_LINK_SECONDS = 7 * 24 * 60 * 60;

export class OperatorError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "OperatorError";
    this.statusCode = statusCode;
  }
}

export type ProvisionInput = {
  brandColor: string | null;
  displayName: string | null;
  email: string;
  name: string;
  webhookUrl: string;
};

export type OperatorCredentials = {
  apiKey: string;
  webhookEndpointId: string;
  webhookSecret: string;
};

export type ProvisionResult = OperatorCredentials & {
  accountId: string;
  created: boolean;
};

type RequestClient = { ipAddress?: string | null; userAgent?: string | null };

type OperatorOptions = {
  database?: DbPool;
  emailService?: EmailService;
  env?: EnvSource;
} & RequestClient;

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/**
 * Whether the Authorization header carries the operator's secret. Both
 * sides are hashed first, so the comparison takes the same time whatever
 * was sent, its length included.
 */
export function checkOperatorSecret(
  authorization: string | null,
  secret: string,
): boolean {
  const match = /^Bearer (.+)$/.exec(authorization ?? "");
  const presented = match?.[1] ?? "";

  return timingSafeEqual(sha256(presented), sha256(secret)) && match !== null;
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new OperatorError("Send a JSON object.");
  }

  return value as Record<string, unknown>;
}

function checkWebhookUrl(value: unknown, env: EnvSource): string {
  try {
    return parseWebhookUrl(value, env).toString();
  } catch (error) {
    if (error instanceof WebhookUrlError) {
      throw new OperatorError(error.message);
    }

    throw error;
  }
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** The provisioning body, checked and tidied. Throws OperatorError (400). */
export function parseProvisionInput(
  body: unknown,
  env: EnvSource = process.env,
): ProvisionInput {
  const input = asObject(body);

  // A logo is not fetched from a URL the caller names: the server would
  // fetch whatever address it was given. The account uploads its logo in
  // Settings.
  if (input.logoUrl !== undefined && input.logoUrl !== null) {
    throw new OperatorError(
      "logoUrl is not supported. The account can upload its logo in Settings.",
    );
  }

  const email = emailSchema.safeParse(input.email);

  if (!email.success) {
    throw new OperatorError("Enter a valid email address.");
  }

  const name = nameSchema.safeParse(
    typeof input.name === "string" ? input.name.trim() : input.name,
  );

  if (!name.success) {
    throw new OperatorError(
      "Enter the person's name, 120 characters or fewer.",
    );
  }

  const rawColor = optionalText(input.brandColor);
  const brandColor = rawColor === null ? null : normalizeBrandColor(rawColor);

  if (rawColor !== null && !brandColor) {
    throw new OperatorError(
      "Enter a color as six letters and digits, such as #1a73e8",
    );
  }

  return {
    brandColor,
    displayName: optionalText(input.displayName),
    email: email.data.toLowerCase(),
    name: name.data,
    webhookUrl: checkWebhookUrl(input.webhookUrl, env),
  };
}

type AccountRow = { email: string; id: string; name: string; role: string };

/**
 * The account for this address, made when there is none: verified, since
 * the operator vouches for the address, and never an administrator. An
 * account the operator did not make is never handed to it.
 */
async function findOrCreateAccount(
  input: ProvisionInput,
  database: DbPool,
): Promise<{ account: AccountRow; created: boolean }> {
  return withTransaction(async (tx) => {
    const existing = await queryOne<AccountRow & { operatorMade: boolean }>(
      tx,
      `
        select u.id, u.name, u.email, u.role,
          (o.user_id is not null) as "operatorMade"
        from public."user" u
        left join public.operator_accounts o on o.user_id = u.id
        where lower(u.email) = $1
        for update of u
      `,
      [input.email],
    );

    if (existing) {
      if (existing.role === "admin") {
        throw new OperatorError(
          "This email address belongs to an administrator of this site.",
          409,
        );
      }

      if (!existing.operatorMade) {
        throw new OperatorError(
          "This email address already has an account that was not made through this endpoint.",
          409,
        );
      }

      return {
        account: {
          email: existing.email,
          id: existing.id,
          name: existing.name,
          role: existing.role,
        },
        created: false,
      };
    }

    const account = await queryOne<AccountRow>(
      tx,
      `
        insert into public."user" (id, name, email, role, "emailVerified")
        values ($1, $2, $3, 'user', true)
        returning id, name, email, role
      `,
      [randomUUID(), input.name, input.email],
    );

    await tx.query(
      `insert into public.operator_accounts (user_id, created_at) values ($1, $2)`,
      [account!.id, Math.floor(Date.now() / 1000)],
    );

    return { account: account!, created: true };
  }, database).catch(async (error: unknown) => {
    // Made by a call that arrived at the same moment: ask again.
    if ((error as { code?: string }).code === "23505") {
      return findOrCreateAccount(input, database);
    }

    throw error;
  });
}

/**
 * A link that lets the person choose their password: Better Auth's own
 * password-reset link, which also gives an account without a password
 * its first one. Stored as Better Auth stores it (plain identifier).
 */
async function issueSetPasswordLink(
  userId: string,
  database: DbPool,
  env: EnvSource,
): Promise<string> {
  const appUrl = requireConfigValue("app", "APP_URL", getEnv(env).appUrl);
  const token = randomBytes(24).toString("base64url");

  await database.query(
    `
      insert into public.verification (id, identifier, value, "expiresAt")
      values ($1, $2, $3, now() + make_interval(secs => $4))
    `,
    [
      randomUUID(),
      `reset-password:${token}`,
      userId,
      SET_PASSWORD_LINK_SECONDS,
    ],
  );

  const login = new URL("/login", appUrl).toString();

  return `${new URL(`/api/auth/reset-password/${token}`, appUrl).toString()}?callbackURL=${encodeURIComponent(login)}`;
}

async function sendSetPasswordEmail(
  account: AccountRow,
  url: string,
  emailService: EmailService,
  env: EnvSource,
) {
  const branding = await getBranding(env);
  const days = SET_PASSWORD_LINK_SECONDS / (24 * 60 * 60);
  const textBody = [
    `Hi ${account.name},`,
    "",
    `An account has been made for you in ${branding.productName}, to send documents for signature. Choose your password to sign in:`,
    "",
    url,
    "",
    `The link works for ${String(days)} days. After that, use "Forgot password" on the sign-in page.`,
  ].join("\n");
  const htmlBody = [
    `<p>Hi ${escapeHtml(account.name)},</p>`,
    `<p>An account has been made for you in ${escapeHtml(branding.productName)}, to send documents for signature. Choose your password to sign in:</p>`,
    `<p><a href="${escapeHtml(url)}">Choose your password</a></p>`,
    `<p>The link works for ${String(days)} days. After that, use &ldquo;Forgot password&rdquo; on the sign-in page.</p>`,
  ].join("");
  const body = withUserEmailLegalFooter({ htmlBody, textBody }, branding, env);

  await emailService.send({
    htmlBody: body.htmlBody,
    subject: `Your ${branding.productName} account`,
    template: "password_reset",
    textBody: body.textBody,
    to: account.email,
  });
}

/**
 * Runs one account's credential change at a time. A retry that arrives
 * while the first call is still running waits for it, so each call sees
 * the keys and endpoint the last one left and never leaves two working.
 * The lock is held on its own connection; the work uses the pool.
 */
async function withAccountLock<T>(
  accountId: string,
  database: DbPool,
  run: () => Promise<T>,
): Promise<T> {
  const client = await database.connect();
  const lockKey = `operator-account:${accountId}`;

  try {
    await client.query("select pg_advisory_lock(hashtextextended($1, 0))", [
      lockKey,
    ]);

    try {
      return await run();
    } finally {
      await client.query("select pg_advisory_unlock(hashtextextended($1, 0))", [
        lockKey,
      ]);
    }
  } finally {
    client.release();
  }
}

/** The person has not chosen a password yet. */
async function hasNoPassword(
  userId: string,
  database: DbPool,
): Promise<boolean> {
  const row = await queryOne<{ id: string }>(
    database,
    `
      select id from public.account
      where "userId" = $1 and "providerId" = 'credential'
      limit 1
    `,
    [userId],
  );

  return row === null;
}

/**
 * A new key and endpoint for the account, then the operator's earlier ones
 * revoked and removed. Made first, so the account is never left without
 * working credentials if a step fails.
 */
async function replaceCredentials(
  account: AccountRow,
  webhookUrl: string,
  database: DbPool,
  env: EnvSource,
  client: RequestClient,
): Promise<OperatorCredentials> {
  const actor = {
    email: account.email,
    ipAddress: client.ipAddress ?? null,
    userAgent: client.userAgent ?? null,
    userId: account.id,
  };
  const earlierKeys = (await listApiKeysForAccount(account.id, database))
    .filter((key) => key.name === OPERATOR_KEY_NAME && key.revokedAt === null)
    .map((key) => key.id);
  const earlierEndpoints = (await listWebhookEndpoints(account.id, database))
    .filter((endpoint) => endpoint.description === OPERATOR_WEBHOOK_DESCRIPTION)
    .map((endpoint) => endpoint.id);

  try {
    const { key } = await createApiKey(
      actor,
      { expiresInDays: null, name: OPERATOR_KEY_NAME, scope: "write" },
      database,
    );
    const { endpoint, secret } = await createWebhookEndpoint(
      actor,
      {
        description: OPERATOR_WEBHOOK_DESCRIPTION,
        events: [...OPERATOR_WEBHOOK_EVENTS],
        ownerUserId: account.id,
        url: webhookUrl,
      },
      { database, env },
    );

    for (const keyId of earlierKeys) {
      await revokeApiKeyForAccount(actor, keyId, database);
    }

    for (const endpointId of earlierEndpoints) {
      await deleteWebhookEndpoint(actor, endpointId, database, account.id);
    }

    return {
      apiKey: key,
      webhookEndpointId: endpoint.id,
      webhookSecret: secret,
    };
  } catch (error) {
    if (error instanceof ApiKeyError || error instanceof WebhookEndpointError) {
      throw new OperatorError(error.message, error.statusCode);
    }

    throw error;
  }
}

/** Makes the account (or finds it) and gives it fresh credentials. */
export async function provisionAccount(
  body: unknown,
  {
    database = getDb(),
    emailService,
    env = process.env,
    ipAddress = null,
    userAgent = null,
  }: OperatorOptions = {},
): Promise<ProvisionResult> {
  const input = parseProvisionInput(body, env);
  const { account, created } = await findOrCreateAccount(input, database);

  if (input.displayName !== null || input.brandColor !== null) {
    try {
      await saveAccountBranding(
        account.id,
        { brandColor: input.brandColor, displayName: input.displayName },
        database,
      );
    } catch (error) {
      if (error instanceof AccountBrandingError) {
        throw new OperatorError(error.message);
      }

      throw error;
    }
  }

  const credentials = await withAccountLock(account.id, database, async () => {
    const made = await replaceCredentials(
      account,
      input.webhookUrl,
      database,
      env,
      { ipAddress, userAgent },
    );

    // Until the person chooses a password, every call sends the link: a
    // retry after a failed send must not leave them without one.
    if (await hasNoPassword(account.id, database)) {
      const url = await issueSetPasswordLink(account.id, database, env);

      await sendSetPasswordEmail(
        account,
        url,
        emailService ?? createEmailService({ env }),
        env,
      );
    }

    return made;
  });

  await recordSystemAuditEvent(
    {
      actorType: "system",
      event: "operator_account_provisioned",
      ipAddress,
      metadata: {
        accountId: account.id,
        created,
        webhookEndpointId: credentials.webhookEndpointId,
      },
      targetUserId: account.id,
      userAgent,
    },
    database,
  );

  return { accountId: account.id, created, ...credentials };
}

/**
 * New credentials for an account the operator made: the webhook goes to
 * the given URL, or where the operator's endpoint pointed before.
 */
export async function rotateAccountCredentials(
  accountId: string,
  body: unknown,
  {
    database = getDb(),
    env = process.env,
    ipAddress = null,
    userAgent = null,
  }: OperatorOptions = {},
): Promise<OperatorCredentials> {
  const input = body === undefined || body === null ? {} : asObject(body);
  // Only an account the operator made: any other is not its to see.
  const account = await queryOne<AccountRow>(
    database,
    `
      select u.id, u.name, u.email, u.role
      from public."user" u
      join public.operator_accounts o on o.user_id = u.id
      where u.id = $1
    `,
    [accountId],
  );

  if (!account) {
    throw new OperatorError("No such account.", 404);
  }

  if (account.role === "admin") {
    throw new OperatorError(
      "This account is an administrator of this site.",
      409,
    );
  }

  const credentials = await withAccountLock(account.id, database, async () => {
    let webhookUrl: string;

    if (input.webhookUrl !== undefined && input.webhookUrl !== null) {
      webhookUrl = checkWebhookUrl(input.webhookUrl, env);
    } else {
      const current = (await listWebhookEndpoints(account.id, database)).find(
        (endpoint) => endpoint.description === OPERATOR_WEBHOOK_DESCRIPTION,
      );

      if (!current) {
        throw new OperatorError(
          "This account has no operator webhook. Send webhookUrl.",
        );
      }

      webhookUrl = current.url;
    }

    return replaceCredentials(account, webhookUrl, database, env, {
      ipAddress,
      userAgent,
    });
  });

  await recordSystemAuditEvent(
    {
      actorType: "system",
      event: "operator_credentials_rotated",
      ipAddress,
      metadata: {
        accountId: account.id,
        webhookEndpointId: credentials.webhookEndpointId,
      },
      targetUserId: account.id,
      userAgent,
    },
    database,
  );

  return credentials;
}
