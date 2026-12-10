import { expect, test } from "@playwright/test";

import { signInAsAdministrator } from "./support/admin-session";
import { writeSamplePdf } from "./support/sample-pdf";

// Runs after signing-flow.spec.ts, which sets up the install and its
// administrator.

test("a draft is saved as a template from Review without being sent", async ({
  page,
}, testInfo) => {
  await signInAsAdministrator(page);

  const pdfPath = await writeSamplePdf(testInfo.outputPath("template.pdf"));

  await page.goto("/envelopes/new");
  await page.getByLabel("Envelope title").fill("Template from review");
  await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
  await page.getByRole("button", { name: "Next ->" }).click();
  await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);

  const envelopeId =
    /\/envelopes\/([^/]+)\/signers$/.exec(page.url())?.[1] ?? "";

  await page.getByLabel("Signer 1 name").fill("Tess Template");
  await page.getByLabel("Signer 1 email").fill("tess.template@example.com");
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(page).toHaveURL(/\/prepare$/);

  await page.getByRole("button", { exact: true, name: "Signature" }).click();

  const placementTarget = page.getByLabel("Place Signature on page 1");
  const box = await placementTarget.boundingBox();

  await placementTarget.click({
    position: { x: box!.width * 0.3, y: box!.height * 0.6 },
  });
  await expect(page.getByRole("status")).toHaveText("Saved");
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(page).toHaveURL(/\/review$/);

  await page.getByRole("button", { name: "Save as template" }).click();

  const dialog = page.getByRole("dialog", { name: "Save as a template" });

  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Save template" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByText("Saved as the template “Template from review”."),
  ).toBeVisible();

  // Still a draft on Review: it can be sent later, or left as it is.
  await expect(page).toHaveURL(new RegExp(`/envelopes/${envelopeId}/review$`));
  await expect(
    page.getByRole("button", { name: "Send envelope" }),
  ).toBeEnabled();

  await page.goto("/templates");
  await expect(page.getByText("Template from review")).toBeVisible();
});
