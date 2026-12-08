import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import { openTestDatabase } from "./db/test-database.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "./electronic-records-disclosure.ts";
import {
  getEnvelopeDetailDataForUser,
  getPrepareEnvelopeDataForUser,
  replaceDraftEnvelopeFields,
} from "./envelopes.ts";
import type { EmailService } from "./services/email.ts";
import { issueSigningLink } from "./services/signing-links.ts";
import type { StorageService } from "./services/storage.ts";
import {
  getSigningPayloadForToken,
  recordSignerConsent,
  submitSigningForToken,
} from "./signing.ts";

// A prefilled field against a real Postgres: the sender gives its value, and
// it is never a signer's task. Run with `npm run test:db`.

process.env.APP_URL ??= "https://sign.example.test";

let database: pg.Pool;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
});

async function draftWithOneSigner(status: "draft" | "sent" = "draft") {
  const userId = randomUUID();
  const envelopeId = randomUUID();
  const signerId = randomUUID();

  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, 'user')`,
    [userId, `${userId}@example.test`],
  );
  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash
      ) values ($1, $2, 'Agreement', $3, $4, 'agreement.pdf', 10, 1, $5)
    `,
    [envelopeId, userId, status, `test/${envelopeId}.pdf`, "a".repeat(64)],
  );
  await database.query(
    `
      insert into envelope_pages (id, envelope_id, page_number, width_pt, height_pt)
      values ($1, $2, 1, 612, 792)
    `,
    [randomUUID(), envelopeId],
  );
  await database.query(
    `
      insert into signers (id, envelope_id, name, email, sign_order, status)
      values ($1, $2, 'Riley Recipient', $3, 1, 'pending')
    `,
    [signerId, envelopeId, `${signerId}@example.test`],
  );

  return { envelopeId, signerId, userId };
}

const box = { height: 0.05, page: 1, width: 0.3, x: 0.1, y: 0.1 };

test("a draft's prefilled field round-trips key and value", async () => {
  const { envelopeId, signerId, userId } = await draftWithOneSigner();

  await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    {
      fields: [
        {
          ...box,
          prefillKey: "book_title",
          prefillValue: "The Long Road",
          signerId,
          type: "prefilled",
        },
      ],
    },
    database,
  );

  const prepared = await getPrepareEnvelopeDataForUser(userId, envelopeId, {
    database,
  });
  const field = prepared?.fields[0];

  assert.equal(field?.type, "prefilled");
  assert.equal(field?.prefillKey, "book_title");
  assert.equal(field?.value, "The Long Road");
});

// The editor replaces its fields with the save's answer after every autosave,
// so the answer must carry the value back, or the next save wipes it.
test("saving a draft's fields answers with the prefilled value", async () => {
  const { envelopeId, signerId, userId } = await draftWithOneSigner();

  const result = await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    {
      fields: [
        {
          ...box,
          prefillKey: "book_title",
          prefillValue: "The Long Road",
          signerId,
          type: "prefilled",
        },
      ],
    },
    database,
  );

  assert.equal(result.fields[0]?.prefillKey, "book_title");
  assert.equal(result.fields[0]?.prefillValue, "The Long Road");
});

test("envelope detail field counts exclude prefilled", async () => {
  const { envelopeId, signerId, userId } = await draftWithOneSigner("sent");

  await database.query(
    `
      insert into fields (
        id, envelope_id, signer_id, type, page, x, y, width, height,
        prefill_key, value
      ) values
        ($1, $3, $4, 'signature', 1, 0.1, 0.5, 0.2, 0.1, null, null),
        ($2, $3, $4, 'prefilled', 1, 0.1, 0.1, 0.3, 0.05, 'book_title', 'The Long Road')
    `,
    [randomUUID(), randomUUID(), envelopeId, signerId],
  );

  const detail = await getEnvelopeDetailDataForUser(
    userId,
    envelopeId,
    database,
  );

  assert.match(detail?.signers[0]?.metaLabel ?? "", /\b1 field\b/);
});

const refuse = async (): Promise<never> => {
  throw new Error("not used");
};

// The first of two signers stores no file and does not finish the
// envelope, so nothing here touches storage.
const storageService: StorageService = {
  deleteObject: refuse,
  getObject: refuse,
  getObjectStream: refuse,
  headObject: refuse,
  putObject: refuse,
};

const emailService: EmailService = {
  async send(message) {
    return { accepted: [message.to], messageId: "m-1", rejected: [] };
  },
  async sendBatch() {
    throw new Error("not used");
  },
};

/**
 * A sent envelope: Riley (first) owns a signature and the prefilled book
 * title, Casey (second) a signature. `turn` says whose link is live.
 */
async function sentWithPrefilled(turn: "riley" | "casey") {
  const userId = randomUUID();
  const envelopeId = randomUUID();
  const rileyId = randomUUID();
  const caseyId = randomUUID();
  const ids = {
    caseySignature: randomUUID(),
    prefilled: randomUUID(),
    rileySignature: randomUUID(),
  };
  const now = Math.floor(Date.now() / 1000);
  const link = await issueSigningLink({ expiresInSeconds: 60, issuedAt: now });

  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, 'user')`,
    [userId, `${userId}@example.test`],
  );
  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash, sent_at
      ) values ($1, $2, 'Agreement', 'sent', $3, 'agreement.pdf', 10, 1, $4, $5)
    `,
    [envelopeId, userId, `test/${envelopeId}.pdf`, "a".repeat(64), now],
  );
  await database.query(
    `
      insert into envelope_pages (id, envelope_id, page_number, width_pt, height_pt)
      values ($1, $2, 1, 612, 792)
    `,
    [randomUUID(), envelopeId],
  );
  const live = (mine: boolean) =>
    mine
      ? [link.tokenHash, link.exp, now, "notified", null]
      : turn === "casey"
        ? [null, null, now, "signed", now]
        : [null, null, null, "pending", null];

  for (const [id, name, order, mine] of [
    [rileyId, "Riley Recipient", 1, turn === "riley"],
    [caseyId, "Casey Second", 2, turn === "casey"],
  ] as const) {
    const [hash, exp, notifiedAt, status, signedAt] = live(mine);

    await database.query(
      `
        insert into signers (
          id, envelope_id, name, email, sign_order, status,
          signing_token_hash, signing_token_expires_at, last_notified_at,
          signed_at
        ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      `,
      [
        id,
        envelopeId,
        name,
        `${id}@example.test`,
        order,
        status,
        hash,
        exp,
        notifiedAt,
        signedAt,
      ],
    );
  }

  await database.query(
    `
      insert into fields (
        id, envelope_id, signer_id, type, page, x, y, width, height,
        prefill_key, value
      ) values
        ($1, $4, $5, 'signature', 1, 0.1, 0.5, 0.2, 0.1, null, null),
        ($2, $4, $5, 'prefilled', 1, 0.1, 0.1, 0.3, 0.05, 'book_title', 'The Long Road'),
        ($3, $4, $6, 'signature', 1, 0.5, 0.5, 0.2, 0.1, null, null)
    `,
    [
      ids.rileySignature,
      ids.prefilled,
      ids.caseySignature,
      envelopeId,
      rileyId,
      caseyId,
    ],
  );
  await recordSignerConsent(
    link.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );

  return { envelopeId, ids, token: link.token };
}

test("second signer's view includes a prefilled field owned by the first signer, with its value", async () => {
  const { ids, token } = await sentWithPrefilled("casey");
  const payload = await getSigningPayloadForToken(token, { database });

  assert.deepEqual(
    payload.prefilledFields.map((field) => [field.id, field.value]),
    [[ids.prefilled, "The Long Road"]],
  );
  assert.ok(
    !payload.currentSignerFields.some((field) => field.id === ids.prefilled),
  );
});

test("a submission naming a prefilled field id leaves its value unchanged", async () => {
  const { ids, token } = await sentWithPrefilled("riley");
  const payload = await getSigningPayloadForToken(token, { database });

  assert.ok(
    !payload.currentSignerFields.some((field) => field.id === ids.prefilled),
  );

  await submitSigningForToken(
    token,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: [
        {
          fieldId: ids.rileySignature,
          inputMethod: "typed",
          type: "signature",
          value: "Riley Recipient",
        },
        { fieldId: ids.prefilled, type: "text", value: "Something else" },
      ],
    },
    { database, emailService, storageService },
  );

  const stored = await database.query<{ value: string | null }>(
    `select value from fields where id = $1`,
    [ids.prefilled],
  );

  assert.equal(stored.rows[0]?.value, "The Long Road");
});
