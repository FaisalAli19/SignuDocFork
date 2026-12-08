import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import type pg from "pg";

import { createApiKey } from "../api-keys.ts";
import { replaceDbPoolForTests } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";

// Two accounts on one install: an account's API key reaches only that
// account's envelopes and templates, on every /api/v1 route. Run with
// `npm run test:db`.

const SRC_DIR = path.resolve(import.meta.dirname, "../..");

// App routes import next/server and @/ aliases, which Next.js resolves for
// itself. Plain Node needs the file names.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^next\/[a-z-]+$/.test(specifier)) {
      return nextResolve(`${specifier}.js`, context);
    }

    if (specifier.startsWith("@/")) {
      const target = path.join(SRC_DIR, specifier.slice(2));
      const resolved = existsSync(`${target}.ts`)
        ? `${target}.ts`
        : existsSync(`${target}.tsx`)
          ? `${target}.tsx`
          : path.join(target, "index.ts");

      return nextResolve(pathToFileURL(resolved).href, context);
    }

    return nextResolve(specifier, context);
  },
});

type Handler = (
  request: Request,
  context: { params: Promise<Record<string, string>> },
) => Promise<Response>;
type ListHandler = (request: Request) => Promise<Response>;

let database: pg.Pool | undefined;
let replaced: pg.Pool | null = null;
const createdUsers: string[] = [];
const createdKeys: string[] = [];
// A site allowed to frame signing pages, so embed-link gets as far as the
// envelope instead of stopping at the origin.
const EMBED_ORIGIN = `https://isolation-${randomUUID().slice(0, 8)}.example.test`;

let routes: {
  embedLink: { POST: Handler };
  envelope: { DELETE: Handler; GET: Handler };
  envelopes: { GET: ListHandler };
  events: { GET: Handler };
  file: { GET: Handler };
  remind: { POST: Handler };
  send: { POST: Handler };
  templateEnvelopes: { POST: Handler };
  templates: { GET: ListHandler };
  voidRoute: { POST: Handler };
  webhookDeliveries: { GET: ListHandler };
};

function db(): pg.Pool {
  assert.ok(database, "The test database did not open.");
  return database;
}

before(async () => {
  database = await openTestDatabase();
  replaced = replaceDbPoolForTests(database);
  await database.query(
    `insert into embed_allowed_origins (origin, created_at) values ($1, 1)`,
    [EMBED_ORIGIN],
  );

  const app = "../../app/api/v1";

  routes = {
    embedLink: (await import(
      `${app}/envelopes/[id]/signers/[signerId]/embed-link/route.ts`
    )) as never,
    envelope: (await import(`${app}/envelopes/[id]/route.ts`)) as never,
    envelopes: (await import(`${app}/envelopes/route.ts`)) as never,
    events: (await import(`${app}/envelopes/[id]/events/route.ts`)) as never,
    file: (await import(
      `${app}/envelopes/[id]/files/[file]/route.ts`
    )) as never,
    remind: (await import(`${app}/envelopes/[id]/remind/route.ts`)) as never,
    send: (await import(`${app}/envelopes/[id]/send/route.ts`)) as never,
    templateEnvelopes: (await import(
      `${app}/templates/[id]/envelopes/route.ts`
    )) as never,
    templates: (await import(`${app}/templates/route.ts`)) as never,
    voidRoute: (await import(`${app}/envelopes/[id]/void/route.ts`)) as never,
    webhookDeliveries: (await import(
      `${app}/webhook-deliveries/route.ts`
    )) as never,
  };
});

after(async () => {
  if (!database) {
    return;
  }

  const pool = database;

  try {
    await pool.query(`delete from embed_allowed_origins where origin = $1`, [
      EMBED_ORIGIN,
    ]);
    await pool.query(
      `delete from public.api_idempotency where api_key_id = any($1)`,
      [createdKeys],
    );
    await pool.query(`delete from public."user" where id = any($1)`, [
      createdUsers,
    ]);
  } finally {
    replaceDbPoolForTests(replaced ?? pool);
    await pool.end();
  }
});

async function createAccount(role: "admin" | "user") {
  const userId = randomUUID();
  const email = `${userId}@example.test`;

  createdUsers.push(userId);
  await db().query(
    `
      insert into public."user" (id, name, email, role, "emailVerified")
      values ($1, $2, $3, $4, true)
    `,
    [userId, `Account ${userId.slice(0, 4)}`, email, role],
  );

  const { key, summary } = await createApiKey(
    { email, userId },
    { expiresInDays: null, name: "Isolation", scope: "write" },
    db(),
  );

  createdKeys.push(summary.id);

  const envelopeId = await createEnvelope(userId, "sent");
  const draftId = await createEnvelope(userId, "draft");
  const signerId = randomUUID();

  await db().query(
    `
      insert into signers (id, envelope_id, name, email, sign_order, status)
      values ($1, $2, 'Signer', 'signer@example.test', 1, 'notified')
    `,
    [signerId, envelopeId],
  );

  const templateId = randomUUID();

  await db().query(
    `
      insert into templates (
        id, user_id, name, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, roles, fields
      ) values ($1, $2, 'Template', $3, 'template.pdf', 4, 1, $4::jsonb, '[]'::jsonb)
    `,
    [
      templateId,
      userId,
      `users/${userId}/templates/${templateId}/source.pdf`,
      JSON.stringify([{ id: "r1", name: "Signer" }]),
    ],
  );

  return { draftId, envelopeId, key, signerId, templateId, userId };
}

async function createEnvelope(userId: string, status: "draft" | "sent") {
  const envelopeId = randomUUID();

  await db().query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash, sent_at
      ) values ($1, $2, $3, $4, $5, 'doc.pdf', 4, 1, $6, $7)
    `,
    [
      envelopeId,
      userId,
      `Envelope ${status}`,
      status,
      `users/${userId}/envelopes/${envelopeId}/source.pdf`,
      "a".repeat(64),
      status === "draft" ? null : Math.floor(Date.now() / 1000),
    ],
  );

  return envelopeId;
}

function call(
  key: string,
  pathname: string,
  method: "DELETE" | "GET" | "POST" = "GET",
  body?: unknown,
) {
  return new Request(`http://localhost:3000/api/v1${pathname}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    method,
  });
}

function params<T extends Record<string, string>>(value: T) {
  return { params: Promise.resolve(value) };
}

async function assertEnvelopeNotFound(response: Response, label: string) {
  assert.equal(response.status, 404, label);
  assert.equal(
    ((await response.json()) as { error: { message: string } }).error.message,
    "Envelope not found.",
    label,
  );
}

test("non-admin key sees only its own envelopes on every v1 route", async () => {
  const a = await createAccount("user");
  const b = await createAccount("user");

  const list = await routes.envelopes.GET(call(a.key, "/envelopes"));

  assert.equal(list.status, 200);
  const listed = ((await list.json()) as { data: { id: string }[] }).data
    .map((envelope) => envelope.id)
    .sort();

  assert.deepEqual(listed, [a.draftId, a.envelopeId].sort());

  const id = b.envelopeId;
  const checks: [string, Promise<Response>][] = [
    [
      "GET /envelopes/{id}",
      routes.envelope.GET(call(a.key, `/envelopes/${id}`), params({ id })),
    ],
    [
      "GET /files/signed",
      routes.file.GET(
        call(a.key, `/envelopes/${id}/files/signed`),
        params({ file: "signed", id }),
      ),
    ],
    [
      "GET /files/certificate",
      routes.file.GET(
        call(a.key, `/envelopes/${id}/files/certificate`),
        params({ file: "certificate", id }),
      ),
    ],
    [
      "GET /events",
      routes.events.GET(call(a.key, `/envelopes/${id}/events`), params({ id })),
    ],
    [
      "POST /void",
      routes.voidRoute.POST(
        call(a.key, `/envelopes/${id}/void`, "POST", {}),
        params({ id }),
      ),
    ],
    [
      "POST /remind",
      routes.remind.POST(
        call(a.key, `/envelopes/${id}/remind`, "POST"),
        params({ id }),
      ),
    ],
    [
      "POST /send (draft)",
      routes.send.POST(
        call(a.key, `/envelopes/${b.draftId}/send`, "POST", {
          permittedUseConfirmed: true,
        }),
        params({ id: b.draftId }),
      ),
    ],
    [
      "DELETE /envelopes/{draft}",
      routes.envelope.DELETE(
        call(a.key, `/envelopes/${b.draftId}`, "DELETE"),
        params({ id: b.draftId }),
      ),
    ],
    [
      "POST /embed-link",
      routes.embedLink.POST(
        call(
          a.key,
          `/envelopes/${id}/signers/${b.signerId}/embed-link`,
          "POST",
          { origin: EMBED_ORIGIN },
        ),
        params({ id, signerId: b.signerId }),
      ),
    ],
  ];

  for (const [label, pending] of checks) {
    await assertEnvelopeNotFound(await pending, label);
  }

  const templates = await routes.templates.GET(call(a.key, "/templates"));

  assert.equal(templates.status, 200);
  assert.deepEqual(
    ((await templates.json()) as { data: { id: string }[] }).data.map(
      (template) => template.id,
    ),
    [a.templateId],
  );

  const fromTemplate = await routes.templateEnvelopes.POST(
    call(a.key, `/templates/${b.templateId}/envelopes`, "POST", {
      signers: [{ email: "x@example.test", name: "X" }],
      title: "Not mine",
    }),
    params({ id: b.templateId }),
  );

  assert.equal(fromTemplate.status, 404);

  // B's envelopes are untouched: still sent, draft still there.
  const { rows } = await db().query<{ id: string; status: string }>(
    `select id, status from envelopes where user_id = $1 order by id`,
    [b.userId],
  );

  assert.deepEqual(
    rows.map((row) => [row.id, row.status]).sort(),
    [
      [b.draftId, "draft"],
      [b.envelopeId, "sent"],
    ].sort(),
  );
  const drafts = await db().query(
    `select 1 from envelopes where user_id = $1 and title = 'Not mine'`,
    [a.userId],
  );

  assert.equal(drafts.rowCount, 0);
});

test("an admin key lists the admin's own envelopes, as before", async () => {
  const admin = await createAccount("admin");
  const other = await createAccount("user");

  const list = await routes.envelopes.GET(call(admin.key, "/envelopes"));

  assert.equal(list.status, 200);
  const listed = ((await list.json()) as { data: { id: string }[] }).data.map(
    (envelope) => envelope.id,
  );

  assert.deepEqual(listed.sort(), [admin.draftId, admin.envelopeId].sort());
  assert.ok(!listed.includes(other.envelopeId));
});

async function addDelivery(ownerUserId: string | null, envelopeId: string) {
  const endpointId = `we_${randomUUID().replaceAll("-", "")}`;
  const deliveryId = `msg_${randomUUID().replaceAll("-", "")}`;

  // Owned by the user, so removing the test's users removes these too.
  await db().query(
    `
      insert into webhook_endpoints (
        id, url, secret_encrypted, events, created_at, updated_at,
        owner_user_id, created_by
      ) values ($1, 'https://hooks.example.test/', 'x', '{envelope.sent}', 1, 1, $2, $2)
    `,
    [endpointId, ownerUserId],
  );
  await db().query(
    `
      insert into webhook_deliveries (
        id, endpoint_id, event_type, envelope_id, payload, status,
        created_at, updated_at
      ) values ($1, $2, 'envelope.sent', $3, '{}', 'delivered', 1, 1)
    `,
    [deliveryId, endpointId, envelopeId],
  );

  return { deliveryId, endpointId };
}

test("GET /webhook-deliveries with an account key lists only deliveries to its endpoints", async () => {
  const a = await createAccount("user");
  const b = await createAccount("user");
  const admin = await createAccount("admin");
  const mine = await addDelivery(a.userId, a.envelopeId);
  const theirs = await addDelivery(b.userId, b.envelopeId);
  const wide = await addDelivery(null, b.envelopeId);

  try {
    const response = await routes.webhookDeliveries.GET(
      call(a.key, "/webhook-deliveries?limit=100"),
    );

    assert.equal(response.status, 200);
    assert.deepEqual(
      ((await response.json()) as { data: { id: string }[] }).data.map(
        (delivery) => delivery.id,
      ),
      [mine.deliveryId],
    );

    // A key that acts for the organization keeps the whole install's view.
    const all = await routes.webhookDeliveries.GET(
      call(admin.key, "/webhook-deliveries?limit=100"),
    );
    const ids = ((await all.json()) as { data: { id: string }[] }).data.map(
      (delivery) => delivery.id,
    );

    for (const expected of [mine, theirs, wide]) {
      assert.ok(ids.includes(expected.deliveryId));
    }
  } finally {
    await db().query(`delete from webhook_endpoints where id = $1`, [
      wide.endpointId,
    ]);
  }
});

test("the API lists a template's prefilled keys and refuses to start it without their values", async () => {
  const account = await createAccount("user");
  const placed = { height: 0.05, page: 1, required: true, width: 0.3, x: 0.1 };

  await db().query(`update templates set fields = $1::jsonb where id = $2`, [
    JSON.stringify([
      { ...placed, signerId: "r1", type: "signature", y: 0.6 },
      {
        ...placed,
        prefillKey: "book_title",
        signerId: "r1",
        type: "prefilled",
        y: 0.1,
      },
    ]),
    account.templateId,
  ]);

  const listed = await routes.templates.GET(call(account.key, "/templates"));

  assert.deepEqual(
    ((await listed.json()) as { data: { prefilledKeys: string[] }[] }).data.map(
      (template) => template.prefilledKeys,
    ),
    [["book_title"]],
  );

  const started = await routes.templateEnvelopes.POST(
    call(account.key, `/templates/${account.templateId}/envelopes`, "POST", {
      signers: [{ email: "x@example.test", name: "X" }],
      title: "No values",
    }),
    params({ id: account.templateId }),
  );

  assert.equal(started.status, 400);
  assert.match(
    ((await started.json()) as { error: { message: string } }).error.message,
    /Missing a value for "book_title"/,
  );
});
