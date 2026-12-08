import { expect, test } from "@playwright/test";

import { signInAsAdministrator } from "./support/admin-session";
import { extractLink, waitForEmail } from "./support/outbox";
import { writeSamplePdf } from "./support/sample-pdf";

// Runs after signing-flow.spec.ts, which sets up the install and its
// administrator.

const SIGNER_EMAIL = "pia.prefilled@example.com";
const AUTHOR_NAME = "Ada Author";
const BOOK_TITLE = "The Long Road";

test("the sender fills a field in, and the signer sees it but cannot change it", async ({
  browser,
  page,
}, testInfo) => {
  await test.step("the sender places a Sender fills field with a key and a value", async () => {
    await signInAsAdministrator(page);

    const pdfPath = await writeSamplePdf(testInfo.outputPath("prefilled.pdf"));

    await page.goto("/envelopes/new");
    await page.getByLabel("Envelope title").fill("A sender-filled field");
    await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
    await page.getByRole("button", { name: "Next ->" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);

    await page.getByLabel("Signer 1 name").fill("Pia Prefilled");
    await page.getByLabel("Signer 1 email").fill(SIGNER_EMAIL);
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/prepare$/);
    await expect(
      page.getByRole("img", { name: "Rendered PDF page 1" }),
    ).toBeVisible();

    const place = async (tool: string, x: number, y: number) => {
      await page.getByRole("button", { exact: true, name: tool }).click();

      const target = page.getByLabel(`Place ${tool} on page 1`);
      const box = await target.boundingBox();

      expect(box).not.toBeNull();
      await target.click({
        position: { x: box!.width * x, y: box!.height * y },
      });
    };

    await place("Signature", 0.3, 0.75);
    await place("Sender fills", 0.15, 0.2);

    const settings = page
      .getByRole("region", { name: "Field settings" })
      .filter({ visible: true });

    await settings.getByRole("textbox", { name: "Key" }).fill("book_title");
    await settings.getByRole("textbox", { name: "Value" }).fill(BOOK_TITLE);
    await expect(
      page.getByRole("button", {
        exact: true,
        name: `Pia Prefilled · ${BOOK_TITLE}`,
      }),
    ).toBeVisible();
    await expect(page.getByRole("status")).toHaveText("Saved");

    // A second Sender fills field: saving it must not wipe the first one's
    // value, and each field's settings show its own value.
    await place("Sender fills", 0.15, 0.4);
    await settings.getByRole("textbox", { name: "Key" }).fill("author_name");
    await settings.getByRole("textbox", { name: "Value" }).fill(AUTHOR_NAME);
    await expect(page.getByRole("status")).toHaveText("Saved");
    await expect(
      page.getByRole("button", {
        exact: true,
        name: `Pia Prefilled · ${BOOK_TITLE}`,
      }),
    ).toBeVisible();

    await page
      .getByRole("button", {
        exact: true,
        name: `Pia Prefilled · ${BOOK_TITLE}`,
      })
      .click();
    await expect(settings.getByRole("textbox", { name: "Key" })).toHaveValue(
      "book_title",
    );
    await expect(settings.getByRole("textbox", { name: "Value" })).toHaveValue(
      BOOK_TITLE,
    );

    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/review$/);
    await page.getByRole("button", { name: "Send envelope" }).click();

    const confirmation = page.getByRole("dialog", {
      name: "Send this envelope?",
    });

    await confirmation.getByRole("checkbox").check();
    await confirmation.getByRole("button", { name: "Send now" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+$/);
  });

  await test.step("the signer sees the value as text and only signs", async () => {
    const invitation = await waitForEmail({
      template: "signing_invitation",
      to: SIGNER_EMAIL,
    });
    const context = await browser.newContext({
      viewport: { height: 900, width: 1440 },
    });
    const signer = await context.newPage();

    await signer.goto(extractLink(invitation.text, "/sign/"));

    const consent = signer.getByRole("dialog", { name: "Before you sign" });

    await consent
      .getByRole("checkbox", {
        name: "I agree to use electronic records and signatures",
      })
      .check();
    await consent.getByRole("button", { name: "Agree and continue" }).click();
    await expect(consent).toBeHidden();

    await expect(signer.getByText(BOOK_TITLE, { exact: true })).toBeVisible();
    await expect(signer.getByRole("textbox", { name: BOOK_TITLE })).toHaveCount(
      0,
    );
    await expect(signer.getByText("1 required remaining")).toBeVisible();

    await signer
      .getByRole("button", { exact: true, name: "Signature" })
      .click();
    await signer
      .getByRole("dialog", { name: "Add your signature" })
      .getByRole("button", { name: "Apply signature" })
      .click();
    await signer.getByRole("button", { name: "Finish" }).click();
    await signer
      .getByRole("dialog", { name: "Finish signing?" })
      .getByRole("button", { name: "Finish signing" })
      .click();
    await expect(signer).toHaveURL(/\/sign\/[^/]+\/done/);
    await context.close();
  });
});
