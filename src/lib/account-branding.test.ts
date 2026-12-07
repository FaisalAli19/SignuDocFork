import assert from "node:assert/strict";
import test from "node:test";

import type { Resend } from "resend";

import {
  AccountBrandingError,
  accountLogoKey,
  buildAccountLogoPath,
  parseAccountBrandingInput,
  saveAccountLogo,
} from "./account-branding.ts";
import { BrandLogoError, MAX_LOGO_BYTES } from "./brand-logo.ts";
import {
  accountSenderFields,
  buildBranding,
  publicBranding,
} from "./branding.ts";
import { createEmailService } from "./services/email.ts";
import { buildSealOptions } from "./services/seal-identity.ts";
import { withSenderName } from "./services/email-addresses.ts";
import { buildSigningInvitationEmail } from "./services/signing-invitation-email.ts";
import { resolveSettings } from "./settings.ts";

// An account's own name, logo and color on its own envelopes. What is
// decided without a database: how account branding lays over the install's,
// and what the input must look like. Saving and reading are in
// account-branding.dbtest.ts.

const NEUTRAL_ENV = { APP_URL: "https://sign.example.test" };

function installSettings(env: Record<string, string> = NEUTRAL_ENV) {
  return {
    ...resolveSettings(null, env),
    brandColor: "#112233",
    logoVersion: "installlogo00001",
    organizationName: "Install Org",
  };
}

const ACCOUNT = {
  brandColor: "#aa3300",
  displayName: "Alpha Press",
  logoUrl: buildAccountLogoPath("user-a", "accountlogo00001"),
  replyTo: "alpha@example.test",
};

test("envelope with unbranded owner uses install branding", () => {
  const install = buildBranding(installSettings());

  assert.deepEqual(buildBranding(installSettings(), null), install);
  assert.deepEqual(
    buildBranding(installSettings(), {
      brandColor: null,
      displayName: null,
      logoUrl: null,
      replyTo: "alpha@example.test",
    }),
    install,
  );
  assert.equal(install.productName, "Install Org");
  assert.equal(install.emailSender, null);
});

test("envelope with branded owner shows the account name, logo and color on the signing page data and in the invitation email's from-name", async () => {
  const branding = buildBranding(installSettings(), ACCOUNT);

  assert.equal(branding.organizationName, "Alpha Press");
  assert.equal(branding.productName, "Alpha Press");
  assert.equal(branding.logoUrl, "/api/brand/account/user-a/accountlogo00001");
  assert.equal(branding.brandColor, "#aa3300");

  // What the signing page gets carries no email address.
  const page = publicBranding(branding);

  assert.equal(page.productName, "Alpha Press");
  assert.equal(page.emailSender, null);

  const invitation = buildSigningInvitationEmail({
    branding,
    envelopeTitle: "Agreement",
    senderName: "Alpha",
    signerEmail: "author@example.test",
    signerName: "Author",
    signingUrl: "https://sign.example.test/sign/token",
  });

  assert.equal(invitation.fromName, "Alpha Press");
  assert.equal(invitation.replyTo, "alpha@example.test");

  // The From header keeps the install's address under the account's name.
  const sent: Array<{ from: string; replyTo?: string }> = [];
  const service = createEmailService({
    env: { EMAIL_DRIVER: "resend" },
    resendClient: {
      emails: {
        send: async (payload: { from: string; replyTo?: string }) => {
          sent.push(payload);

          return { data: { id: "email_1" }, error: null, headers: {} };
        },
      },
    } as unknown as Resend,
    resolveAddresses: async () => ({
      senderAddress: "Install Org <sign@install.example.test>",
      supportAddress: "help@install.example.test",
    }),
  });

  await service.send(invitation);

  assert.equal(sent[0].from, "Alpha Press <sign@install.example.test>");
  assert.equal(sent[0].replyTo, "alpha@example.test");
});

test("an account name with header characters is cleaned in the From header", () => {
  const branding = buildBranding(installSettings(), {
    ...ACCOUNT,
    displayName: 'Evil" <x@y.test>',
  });

  assert.equal(
    withSenderName(
      "Install Org <sign@install.example.test>",
      accountSenderFields(branding).fromName,
    ),
    "Evil x y.test <sign@install.example.test>",
  );
});

test("an install without account branding sends as before", () => {
  assert.deepEqual(
    accountSenderFields(buildBranding(installSettings(), null)),
    {},
  );
});

test("the hosted service ignores account branding", () => {
  const branding = buildBranding(
    installSettings({ ...NEUTRAL_ENV, HOSTED_MODE: "1" }),
    ACCOUNT,
  );

  assert.equal(branding.productName, "SignuDoc");
  assert.equal(branding.logoUrl, null);
  assert.equal(branding.brandColor, null);
  assert.equal(branding.emailSender, null);
});

test("brand_color must be #rrggbb (reuse brand-color.ts)", () => {
  assert.deepEqual(
    parseAccountBrandingInput({ brandColor: "#1A73E8", displayName: " A " }),
    { brandColor: "#1a73e8", displayName: "A" },
  );
  assert.deepEqual(
    parseAccountBrandingInput({ brandColor: "17e", displayName: "" }),
    { brandColor: "#1177ee", displayName: null },
  );
  assert.deepEqual(parseAccountBrandingInput({}), {
    brandColor: null,
    displayName: null,
  });

  for (const brandColor of ["red", "#12345", "#gggggg", 42]) {
    assert.throws(
      () => parseAccountBrandingInput({ brandColor, displayName: "A" }),
      (error: unknown) =>
        error instanceof AccountBrandingError &&
        error.message ===
          "Enter a color as six letters and digits, such as #1a73e8",
    );
  }

  assert.throws(
    () => parseAccountBrandingInput({ displayName: "x".repeat(121) }),
    AccountBrandingError,
  );
});

test("logo over MAX_LOGO_BYTES or wrong type is refused with the existing messages", async () => {
  const untouched = {
    database: {
      query: async () => {
        throw new Error("The database must not be reached.");
      },
    },
    storage: {
      putObject: async () => {
        throw new Error("Storage must not be reached.");
      },
    },
  } as never;

  await assert.rejects(
    saveAccountLogo("user-a", new Uint8Array(MAX_LOGO_BYTES + 1), untouched),
    (error: unknown) =>
      error instanceof BrandLogoError &&
      error.statusCode === 413 &&
      error.message === "The logo must be 512 KB or smaller.",
  );
  await assert.rejects(
    saveAccountLogo(
      "user-a",
      new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
      untouched,
    ),
    (error: unknown) =>
      error instanceof BrandLogoError &&
      error.message === "The logo must be a PNG, JPEG or WebP image.",
  );
});

test("account logos are stored per account and version", () => {
  assert.equal(
    accountLogoKey("user-a", "abc123"),
    "account-branding/user-a/abc123",
  );
});

test("the seal names the install, not the account: the install's key does not vouch for a name an account chose", () => {
  const install = buildBranding(installSettings());
  const options = buildSealOptions(
    install,
    "signed-document",
    null,
    "Alpha Press",
  );

  assert.equal(options.name, "Install Org");
  assert.match(options.reason, /Alpha Press \(name chosen by the sender\)/);
  assert.match(
    buildSealOptions(install, "certificate", null, "Alpha Press").reason,
    /Alpha Press \(name chosen by the sender\)/,
  );
  assert.equal(
    buildSealOptions(install, "signed-document", null, null).reason,
    "Signed with Install Org; sealed so that later changes are detectable",
  );
});

test("an account cannot take the install's own name", () => {
  for (const displayName of ["Install Org", "  install   org "]) {
    assert.throws(
      () =>
        parseAccountBrandingInput(
          { displayName },
          { installName: "Install Org" },
        ),
      (error: unknown) =>
        error instanceof AccountBrandingError &&
        /the site's own name/.test(error.message),
    );
  }

  assert.deepEqual(
    parseAccountBrandingInput(
      { displayName: "Install Org Press" },
      { installName: "Install Org" },
    ),
    { brandColor: null, displayName: "Install Org Press" },
  );
});

test("an account cannot take SignuDoc's name, and a name the install takes later stops showing", () => {
  assert.throws(
    () => parseAccountBrandingInput({ displayName: "signudoc" }),
    /the site's own name/,
  );

  // Saved before the install was renamed to the same name.
  const branding = buildBranding(installSettings(), {
    ...ACCOUNT,
    displayName: "INSTALL  org",
  });

  assert.equal(branding.productName, "Install Org");
  assert.equal(branding.emailSender, null);
  // The rest of the account's branding still shows.
  assert.equal(branding.brandColor, "#aa3300");
});
