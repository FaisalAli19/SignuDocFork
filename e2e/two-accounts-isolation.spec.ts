import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Page,
} from "@playwright/test";
import pg from "pg";

import {
  e2eDatabaseUrl,
  e2eOperatorSecret,
  e2eSetupToken,
} from "../playwright.config";
import { E2E_PASSWORD, signInAsAdministrator } from "./support/admin-session";
import { extractLink, waitForEmail } from "./support/outbox";
import { writeSamplePdf } from "./support/sample-pdf";
import { startSignInWindowAfresh } from "./support/sign-in-limit";
import {
  startWebhookReceiver,
  type ReceivedWebhook,
} from "./support/webhook-receiver";

// Two accounts on one install, made by an operator, never see each other's
// documents: not on their dashboards, not by address, not through the API,
// not through their webhooks. Each signer sees the sending account's own
// name. The administrator sees both.
//
// Named to run after signing-flow.spec.ts, which sets up the install. Run on
// its own, it sets the install up itself.

const ACCOUNT_PASSWORD = "a long password for an operator account 7";

type Account = {
  apiKey: string;
  displayName: string;
  email: string;
  envelopeId: string;
  envelopeTitle: string;
  id: string;
  page: Page;
  receiver: Awaited<ReturnType<typeof startWebhookReceiver>>;
  signerEmail: string;
  templateId: string;
};

async function withDatabase<T>(work: (client: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: e2eDatabaseUrl });

  await client.connect();

  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Sets the install up when nothing has yet (this spec run on its own). */
async function ensureInstallIsSetUp(request: APIRequestContext) {
  const hasAdmin = await withDatabase(
    async (client) =>
      ((
        await client.query(
          `select 1 from public."user" where role = 'admin' limit 1`,
        )
      ).rowCount ?? 0) > 0,
  );

  if (hasAdmin) {
    return;
  }

  const response = await request.post("/api/setup", {
    data: {
      email: `admin+${String(Date.now())}@example.com`,
      fullName: "Ada Admin",
      organizationName: "Isolation Test Install",
      password: E2E_PASSWORD,
      setupToken: e2eSetupToken,
      supportAddress: "help@example.com",
    },
  });

  expect(response.ok()).toBe(true);
}

async function provision(
  request: APIRequestContext,
  input: { displayName: string; email: string; webhookUrl: string },
) {
  const response = await request.post("/api/operator/accounts", {
    data: { ...input, name: `${input.displayName} Owner` },
    headers: { authorization: `Bearer ${e2eOperatorSecret}` },
  });

  expect(response.status()).toBe(201);

  return (await response.json()) as {
    accountId: string;
    apiKey: string;
    created: boolean;
    webhookEndpointId: string;
    webhookSecret: string;
  };
}

/** Opens the emailed link, chooses a password and signs in. */
async function setPasswordAndSignIn(browser: Browser, email: string) {
  const welcome = await waitForEmail({ template: "password_reset", to: email });
  const context = await browser.newContext({
    viewport: { height: 900, width: 1440 },
  });
  const page = await context.newPage();

  await page.goto(extractLink(welcome.text, "/api/auth/reset-password/"));
  await page.getByLabel("New password").fill(ACCOUNT_PASSWORD);
  await page.getByRole("button", { name: "Update password" }).click();
  await expect(
    page.getByText(
      "Your password has been reset. Log in with your new password.",
    ),
  ).toBeVisible();

  await withDatabase((client) => startSignInWindowAfresh(client));
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(ACCOUNT_PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  return page;
}

/** Uploads, sends to one signer, and saves the envelope as a template. */
async function sendAndSaveTemplate(
  page: Page,
  pdfPath: string,
  input: { signerEmail: string; title: string; templateName: string },
) {
  await page.goto("/envelopes/new");
  await page.getByLabel("Envelope title").fill(input.title);
  await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
  await page.getByRole("button", { name: "Next ->" }).click();
  await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);

  await page.getByLabel("Signer 1 name").fill("Sam Signer");
  await page.getByLabel("Signer 1 email").fill(input.signerEmail);
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(page).toHaveURL(/\/prepare$/);

  const placementTarget = page.getByLabel("Place Signature on page 1");

  await page.getByRole("button", { exact: true, name: "Signature" }).click();

  const box = await placementTarget.boundingBox();

  await placementTarget.click({
    position: { x: box!.width * 0.3, y: box!.height * 0.6 },
  });
  await expect(page.getByRole("status")).toHaveText("Saved");
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(page).toHaveURL(/\/review$/);
  await page.getByRole("button", { name: "Send envelope" }).click();

  const confirmation = page.getByRole("dialog", {
    name: "Send this envelope?",
  });

  await confirmation.getByRole("checkbox").check();
  await confirmation.getByRole("button", { name: "Send now" }).click();
  await expect(page).toHaveURL(/\/envelopes\/[^/]+$/);

  const envelopeId = new URL(page.url()).pathname.split("/").pop()!;

  await page.getByRole("button", { name: "Save as template" }).click();

  const dialog = page.getByRole("dialog", { name: "Save as a template" });

  await dialog.getByLabel("Template name").fill(input.templateName);
  await dialog.getByLabel(/Signer 1, here/).fill("Author");
  await dialog.getByRole("button", { name: "Save template" }).click();
  await expect(dialog).toBeHidden();

  const templateId = await withDatabase(async (client) => {
    const row = await client.query<{ id: string }>(
      `select id from templates where name = $1`,
      [input.templateName],
    );

    return row.rows[0]?.id ?? "";
  });

  expect(templateId).not.toBe("");

  return { envelopeId, templateId };
}

function envelopeIdsIn(received: ReceivedWebhook[]): string[] {
  return received
    .filter((webhook) => webhook.json.type !== "webhook.test")
    .map(
      (webhook) =>
        (webhook.json.data.envelope as { id?: string } | undefined)?.id ?? "",
    );
}

test("two accounts made by the operator never see each other's documents", async ({
  browser,
  page,
  request,
}, testInfo) => {
  test.setTimeout(300_000);

  const runId = String(Date.now());
  const accounts: Account[] = [];

  await test.step("the install has an administrator", async () => {
    await ensureInstallIsSetUp(request);
  });

  await test.step("the operator makes two accounts, each with its own webhook", async () => {
    for (const [letter, displayName] of [
      ["a", "Alpha Press"],
      ["b", "Beta Books"],
    ] as const) {
      const receiver = await startWebhookReceiver();
      const email = `operator-${letter}+${runId}@example.com`;
      const made = await provision(request, {
        displayName,
        email,
        webhookUrl: receiver.url,
      });

      expect(made.created).toBe(true);
      accounts.push({
        apiKey: made.apiKey,
        displayName,
        email,
        envelopeId: "",
        envelopeTitle: `${displayName} agreement ${runId}`,
        id: made.accountId,
        page,
        receiver,
        signerEmail: `signer-${letter}+${runId}@example.com`,
        templateId: "",
      });
    }
  });

  const [alpha, beta] = accounts;

  await test.step("each sets a password from the emailed link, sends a document and saves a template", async () => {
    const pdfPath = await writeSamplePdf(testInfo.outputPath("isolation.pdf"));

    for (const account of accounts) {
      account.page = await setPasswordAndSignIn(browser, account.email);

      const sent = await sendAndSaveTemplate(account.page, pdfPath, {
        signerEmail: account.signerEmail,
        templateName: `${account.displayName} template ${runId}`,
        title: account.envelopeTitle,
      });

      account.envelopeId = sent.envelopeId;
      account.templateId = sent.templateId;
    }
  });

  await test.step("each dashboard shows only its own envelope", async () => {
    for (const [own, other] of [
      [alpha, beta],
      [beta, alpha],
    ] as const) {
      await own.page.goto("/dashboard");
      await expect(own.page.getByText(own.envelopeTitle)).toBeVisible();
      await expect(own.page.getByText(other.envelopeTitle)).toHaveCount(0);
    }
  });

  await test.step("the other's envelope and templates cannot be opened", async () => {
    for (const [own, other] of [
      [alpha, beta],
      [beta, alpha],
    ] as const) {
      await own.page.goto(`/envelopes/${other.envelopeId}`);
      await expect(
        own.page.getByText("This envelope is unavailable"),
      ).toBeVisible();

      // Next.js streams a page's not-found answer after the layout, so the
      // status can be 200: what the page shows is the check.
      for (const path of [
        `/templates/${other.templateId}/use`,
        `/templates/${other.templateId}/send-many`,
      ]) {
        await own.page.goto(path);
        await expect(
          own.page.getByRole("heading", { name: "Page not found" }),
          path,
        ).toBeVisible();
        await expect(
          own.page.getByText(`${other.displayName} template`),
        ).toHaveCount(0);
      }
    }
  });

  await test.step("an account's API key gets 404 for the other's envelope, files and template", async () => {
    const authorization = { authorization: `Bearer ${alpha.apiKey}` };

    // Its own envelope is there, so the key works.
    expect(
      (
        await request.get(`/api/v1/envelopes/${alpha.envelopeId}`, {
          headers: authorization,
        })
      ).status(),
    ).toBe(200);

    for (const path of [
      `/api/v1/envelopes/${beta.envelopeId}`,
      `/api/v1/envelopes/${beta.envelopeId}/files/signed`,
      `/api/v1/envelopes/${beta.envelopeId}/files/certificate`,
    ]) {
      expect(
        (await request.get(path, { headers: authorization })).status(),
        path,
      ).toBe(404);
    }

    const fromTemplate = await request.post(
      `/api/v1/templates/${beta.templateId}/envelopes`,
      {
        data: {
          signers: [{ email: "x@example.com", name: "X" }],
          title: "Not mine",
        },
        headers: authorization,
      },
    );

    expect(fromTemplate.status()).toBe(404);

    const templates = (await (
      await request.get("/api/v1/templates", { headers: authorization })
    ).json()) as { data: Array<{ id: string }> };

    expect(templates.data.map((template) => template.id)).toEqual([
      alpha.templateId,
    ]);
  });

  await test.step("each webhook hears only its own account's envelope", async () => {
    for (const [own, other] of [
      [alpha, beta],
      [beta, alpha],
    ] as const) {
      await expect
        .poll(() => envelopeIdsIn(own.receiver.received))
        .toContain(own.envelopeId);
      expect(envelopeIdsIn(own.receiver.received)).not.toContain(
        other.envelopeId,
      );
      expect(
        envelopeIdsIn(own.receiver.received).every(
          (id) => id === own.envelopeId,
        ),
      ).toBe(true);
    }
  });

  await test.step("each signer sees the sending account's own name", async () => {
    for (const [own, other] of [
      [beta, alpha],
      [alpha, beta],
    ] as const) {
      const invitation = await waitForEmail({
        template: "signing_invitation",
        to: own.signerEmail,
      });

      // From the account's name, at the install's address; replies to it.
      expect((invitation as { from?: string }).from).toMatch(
        new RegExp(`^${own.displayName} <`),
      );
      expect(invitation.replyTo).toBe(own.email);

      const signerContext = await browser.newContext({
        viewport: { height: 900, width: 1440 },
      });
      const signerPage = await signerContext.newPage();

      await signerPage.goto(extractLink(invitation.text, "/sign/"));

      // The page behind the consent dialog is inert until it is answered.
      const consent = signerPage.getByRole("dialog", {
        name: "Before you sign",
      });

      await consent
        .getByRole("checkbox", {
          name: "I agree to use electronic records and signatures",
        })
        .check();
      await consent.getByRole("button", { name: "Agree and continue" }).click();
      await expect(consent).toBeHidden();
      await expect(
        signerPage.getByRole("link", { name: own.displayName }).first(),
      ).toBeVisible();
      await expect(
        signerPage.getByRole("link", { name: other.displayName }),
      ).toHaveCount(0);
      await signerContext.close();
    }
  });

  await test.step("the administrator's Everyone's view shows both", async () => {
    await signInAsAdministrator(page);
    await page.goto("/dashboard?view=all");
    await expect(page.getByText(alpha.envelopeTitle)).toBeVisible();
    await expect(page.getByText(beta.envelopeTitle)).toBeVisible();
  });

  for (const account of accounts) {
    await account.receiver.close();
  }
});
