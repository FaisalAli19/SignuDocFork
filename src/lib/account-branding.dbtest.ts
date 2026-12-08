import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import {
  brandingForEnvelope,
  brandingForEnvelopeOwner,
  brandingForSigningToken,
  readAccountBranding,
  readAccountLogo,
  removeAccountLogo,
  saveAccountBranding,
  saveAccountLogo,
} from "./account-branding.ts";
import { openTestDatabase } from "./db/test-database.ts";
import { hashOpaqueToken } from "./services/opaque-tokens.ts";
import {
  StorageObjectNotFoundError,
  type StorageService,
} from "./services/storage.ts";
import { resolveSettings } from "./settings.ts";

// An account's own name, logo and color, against a real Postgres: each
// account's are its own, and an envelope shows its owner's. Run with
// `npm run test:db`.

const ONE_PIXEL_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
);

let database: pg.Pool | undefined;
const createdUsers: string[] = [];
const settings = {
  ...resolveSettings(null, { APP_URL: "https://sign.example.test" }),
  organizationName: "Install Org",
};

function db(): pg.Pool {
  assert.ok(database, "The test database did not open.");
  return database;
}

function memoryStorage() {
  const objects = new Map<string, { body: Uint8Array; contentType: string }>();
  const storage = {
    async deleteObject(key: string) {
      objects.delete(key);
    },
    async getObject(key: string) {
      const object = objects.get(key);

      if (!object) {
        throw new StorageObjectNotFoundError(key);
      }

      return { ...object, bucketName: "memory", key };
    },
    async putObject(input: {
      body: Uint8Array;
      contentType: string;
      key: string;
    }) {
      objects.set(input.key, {
        body: input.body,
        contentType: input.contentType,
      });

      return { bucketName: "memory", key: input.key };
    },
  } as unknown as StorageService;

  return { objects, storage };
}

before(async () => {
  database = await openTestDatabase();
});

after(async () => {
  if (database) {
    await database.query(`delete from public."user" where id = any($1)`, [
      createdUsers,
    ]);
    await database.end();
  }
});

async function createAccount() {
  const userId = randomUUID();
  const email = `${userId}@example.test`;

  createdUsers.push(userId);
  await db().query(
    `
      insert into public."user" (id, name, email, role, "emailVerified")
      values ($1, $2, $3, 'user', true)
    `,
    [userId, `Account ${userId.slice(0, 4)}`, email],
  );

  const envelopeId = randomUUID();

  await db().query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash, sent_at
      ) values ($1, $2, 'Agreement', 'sent', $3, 'doc.pdf', 4, 1, $4, 1)
    `,
    [
      envelopeId,
      userId,
      `users/${userId}/envelopes/${envelopeId}/source.pdf`,
      "a".repeat(64),
    ],
  );

  const token = `token-${randomUUID()}`;

  await db().query(
    `
      insert into signers (
        id, envelope_id, name, email, sign_order, status, signing_token_hash
      ) values ($1, $2, 'Signer', 'signer@example.test', 1, 'notified', $3)
    `,
    [randomUUID(), envelopeId, hashOpaqueToken(token)],
  );

  return { email, envelopeId, token, userId };
}

test("envelope with unbranded owner uses install branding", async () => {
  const account = await createAccount();

  assert.equal(await readAccountBranding(account.userId, db()), null);

  const branding = await brandingForEnvelopeOwner(
    account.userId,
    settings,
    db(),
  );

  assert.equal(branding.productName, "Install Org");
  assert.equal(branding.emailSender, null);
});

test("envelope with branded owner shows the account name, logo and color on the signing page data and in the invitation email's from-name", async () => {
  const account = await createAccount();
  const { storage } = memoryStorage();

  await saveAccountBranding(
    account.userId,
    { brandColor: "#aa3300", displayName: "Alpha Press" },
    db(),
  );

  const version = await saveAccountLogo(account.userId, ONE_PIXEL_PNG, {
    database: db(),
    storage,
  });

  assert.deepEqual(await readAccountBranding(account.userId, db()), {
    brandColor: "#aa3300",
    displayName: "Alpha Press",
    logoUrl: `/api/brand/account/${account.userId}/${version}`,
  });

  const byOwner = await brandingForEnvelopeOwner(
    account.userId,
    settings,
    db(),
  );

  assert.equal(byOwner.productName, "Alpha Press");
  assert.equal(byOwner.brandColor, "#aa3300");
  assert.equal(
    byOwner.logoUrl,
    `/api/brand/account/${account.userId}/${version}`,
  );
  assert.deepEqual(byOwner.emailSender, {
    name: "Alpha Press",
    replyTo: account.email,
  });

  // The signing page finds the owner from the link, spent or not.
  const byToken = await brandingForSigningToken(account.token, settings, db());

  assert.equal(byToken.productName, "Alpha Press");
  assert.equal(
    (await brandingForEnvelope(account.envelopeId, settings, db())).productName,
    "Alpha Press",
  );
  assert.equal(
    (await brandingForSigningToken("no-such-token", settings, db()))
      .productName,
    "Install Org",
  );

  const logo = await readAccountLogo(account.userId, version, {
    database: db(),
    storage,
  });

  assert.equal(logo?.contentType, "image/png");
  assert.deepEqual(logo?.bytes, ONE_PIXEL_PNG);
  assert.equal(
    await readAccountLogo(account.userId, "otherversion0000", {
      database: db(),
      storage,
    }),
    null,
  );
});

test("account cannot change another account's branding", async () => {
  const alpha = await createAccount();
  const beta = await createAccount();
  const { objects, storage } = memoryStorage();

  await saveAccountBranding(
    beta.userId,
    { brandColor: "#003366", displayName: "Beta Books" },
    db(),
  );

  const betaVersion = await saveAccountLogo(beta.userId, ONE_PIXEL_PNG, {
    database: db(),
    storage,
  });
  const betaBefore = await readAccountBranding(beta.userId, db());

  await saveAccountBranding(
    alpha.userId,
    { brandColor: "#aa3300", displayName: "Alpha Press" },
    db(),
  );
  await saveAccountLogo(alpha.userId, ONE_PIXEL_PNG, {
    database: db(),
    storage,
  });
  await removeAccountLogo(alpha.userId, { database: db(), storage });

  assert.deepEqual(await readAccountBranding(beta.userId, db()), betaBefore);
  assert.ok(objects.has(`account-branding/${beta.userId}/${betaVersion}`));
  // Alpha's own logo is gone; the same image under Beta is not served
  // under Alpha's address.
  assert.equal(
    (await readAccountBranding(alpha.userId, db()))?.logoUrl ?? null,
    null,
  );
  assert.equal(
    await readAccountLogo(alpha.userId, betaVersion, {
      database: db(),
      storage,
    }),
    null,
  );
  assert.equal(
    (await brandingForEnvelopeOwner(beta.userId, settings, db())).productName,
    "Beta Books",
  );
  assert.equal(
    (await brandingForEnvelopeOwner(alpha.userId, settings, db())).productName,
    "Alpha Press",
  );
});

test("clearing the name and color goes back to the install's", async () => {
  const account = await createAccount();

  await saveAccountBranding(
    account.userId,
    { brandColor: "#aa3300", displayName: "Alpha Press" },
    db(),
  );
  await saveAccountBranding(
    account.userId,
    { brandColor: null, displayName: null },
    db(),
  );

  const branding = await brandingForEnvelopeOwner(
    account.userId,
    settings,
    db(),
  );

  assert.equal(branding.productName, "Install Org");
  assert.equal(branding.emailSender, null);
});

test("an account cannot save the install's own name", async () => {
  const account = await createAccount();
  const client = await db().connect();

  // The install's name is set only inside this transaction, which is rolled
  // back: other tests share the settings row.
  try {
    await client.query("begin");
    await client.query(
      `
        insert into public.app_settings (
          id, signup_mode, organization_name, created_at, updated_at
        )
        values (true, 'open', 'Install Org', 1, 1)
        on conflict (id) do update set organization_name = 'Install Org'
      `,
    );
    await assert.rejects(
      saveAccountBranding(
        account.userId,
        { brandColor: null, displayName: "INSTALL ORG" },
        client,
      ),
      /the site's own name/,
    );
  } finally {
    await client.query("rollback");
    client.release();
  }
});
