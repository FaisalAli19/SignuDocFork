import { readEnv, type EnvSource } from "../../utils/env.ts";
import { type EmailAddresses, withSenderName } from "../email-addresses.ts";
import type {
  EmailDeliveryResult,
  EmailSendOptions,
  EmailService,
  TransactionalEmailMessage,
} from "../email.ts";
import {
  assertServiceConfig,
  ServiceConfigurationError,
} from "../service-config.ts";
import { RATE_LIMIT_RETRIES, rateLimitWaitMs, waitFor } from "./retry.ts";

// Mailgun, through its HTTP API with fetch: one request per message.
// MAILGUN_DOMAIN is the sending domain set up in Mailgun; MAILGUN_REGION=eu
// uses Mailgun's EU endpoint for a domain made there.
// https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/messages

const REQUIRED_VARIABLES = ["MAILGUN_API_KEY", "MAILGUN_DOMAIN"] as const;

/**
 * Mailgun takes at most 25 MB per message, counted after attachments are
 * base64 encoded, which makes them a third larger. Above this the message
 * goes out with links only.
 */
export const MAILGUN_MAX_ATTACHMENT_BYTES = 18 * 1024 * 1024;

type MailgunConfig = { apiKey: string; baseUrl: string; domain: string };

function readMailgunConfig(env: EnvSource): MailgunConfig {
  assertServiceConfig("email", REQUIRED_VARIABLES, env);

  const domain = readEnv(env, "MAILGUN_DOMAIN")!.toLowerCase();
  const region = readEnv(env, "MAILGUN_REGION")?.toLowerCase();

  return {
    apiKey: readEnv(env, "MAILGUN_API_KEY")!,
    baseUrl:
      region === "eu"
        ? "https://api.eu.mailgun.net"
        : "https://api.mailgun.net",
    domain,
  };
}

/**
 * The address mail goes out from when none is set, on the Mailgun sending
 * domain so that it passes the domain's SPF and DKIM checks.
 */
export function mailgunFallbackSenderAddress(env: EnvSource): string {
  const domain = readEnv(env, "MAILGUN_DOMAIN")?.toLowerCase();

  return `noreply@${domain ?? "localhost"}`;
}

function buildForm(
  message: TransactionalEmailMessage,
  addresses: EmailAddresses,
  options?: EmailSendOptions,
): FormData {
  const form = new FormData();
  const replyTo = message.replyTo ?? addresses.supportAddress;

  form.append(
    "from",
    withSenderName(addresses.senderAddress, message.fromName),
  );
  form.append("to", message.to);
  form.append("subject", message.subject);
  form.append("text", message.textBody);

  if (message.htmlBody) {
    form.append("html", message.htmlBody);
  }

  if (replyTo) {
    form.append("h:Reply-To", replyTo);
  }

  form.append("o:tag", message.template);

  // Mailgun has no idempotent send. The key is kept as a variable on the
  // message, where Mailgun's logs show it, rather than as a header the
  // recipient can read.
  if (options?.idempotencyKey) {
    form.append("v:idempotency-key", options.idempotencyKey);
  }

  for (const attachment of message.attachments ?? []) {
    form.append(
      "attachment",
      new Blob([attachment.content as Uint8Array<ArrayBuffer>], {
        type: attachment.contentType,
      }),
      attachment.filename,
    );
  }

  return form;
}

async function describeRefusal(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");

  try {
    const parsed = JSON.parse(text) as { message?: unknown };

    if (typeof parsed.message === "string" && parsed.message) {
      return parsed.message;
    }
  } catch {
    // Not JSON: the text itself, if short, says what went wrong.
  }

  return text.trim().slice(0, 200) || response.statusText || "no reason";
}

export function createMailgunEmailService({
  env = process.env,
  fetchImpl = fetch,
  resolveAddresses,
  sleep = waitFor,
}: {
  env?: EnvSource;
  fetchImpl?: typeof fetch;
  resolveAddresses: () => Promise<EmailAddresses>;
  /** Replaced in tests, so that they do not really wait. */
  sleep?: (milliseconds: number) => Promise<void>;
}): EmailService {
  const config = readMailgunConfig(env);
  const endpoint = `${config.baseUrl}/v3/${encodeURIComponent(config.domain)}/messages`;
  const authorization = `Basic ${Buffer.from(`api:${config.apiKey}`).toString("base64")}`;

  async function sendOne(
    message: TransactionalEmailMessage,
    addresses: EmailAddresses,
    options?: EmailSendOptions,
  ): Promise<EmailDeliveryResult> {
    for (let attempt = 0; ; attempt += 1) {
      // A FormData body is read once, so each try builds its own.
      const response = await fetchImpl(endpoint, {
        body: buildForm(message, addresses, options),
        headers: { authorization },
        method: "POST",
      });

      if (response.ok) {
        const data = (await response.json().catch(() => ({}))) as {
          id?: unknown;
        };

        return {
          accepted: [message.to],
          messageId: typeof data.id === "string" ? data.id : undefined,
          rejected: [],
        };
      }

      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);

        // The same setup state as a missing key, so callers say email is
        // not connected instead of failing as if the server broke.
        throw new ServiceConfigurationError("email", ["MAILGUN_API_KEY"]);
      }

      if (response.status === 429 && attempt < RATE_LIMIT_RETRIES) {
        await response.body?.cancel().catch(() => undefined);
        await sleep(rateLimitWaitMs(response.headers.get("retry-after")));
        continue;
      }

      throw new Error(
        `Mailgun refused the message (${String(response.status)}): ${await describeRefusal(response)}`,
      );
    }
  }

  return {
    async send(message, options) {
      return sendOne(message, await resolveAddresses(), options);
    },
    async sendBatch(messages, options) {
      if (messages.length === 0) {
        return [];
      }

      if (messages.some((message) => message.attachments?.length)) {
        throw new Error("Messages with attachments must be sent one by one.");
      }

      const addresses = await resolveAddresses();
      const results: EmailDeliveryResult[] = [];

      // One at a time, so a rate limit slows the batch instead of failing
      // part of it.
      for (const message of messages) {
        results.push(await sendOne(message, addresses, options));
      }

      return results;
    },
  };
}
