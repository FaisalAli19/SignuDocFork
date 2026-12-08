import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import { openTestDatabase } from "./db/test-database.ts";
import {
  getEnvelopeDetailDataForUser,
  getPrepareEnvelopeDataForUser,
  replaceDraftEnvelopeFields,
} from "./envelopes.ts";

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
