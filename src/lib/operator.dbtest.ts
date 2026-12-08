import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import type pg from "pg";

import { authenticateApiKey } from "./api-keys.ts";
import { replaceDbPoolForTests } from "./db/connection.ts";
import { openTestDatabase } from "./db/test-database.ts";

// The operator's provisioning calls, through the real routes, against a
// real Postgres: the account, its API key and its webhook endpoint in one
// call, and new credentials in another. Run with `npm run test:db`.

const SRC_DIR = path.resolve(import.meta.dirname, "..");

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

const SECRET = `operator-${randomUUID()}-${randomUUID()}`;
const APP_URL = "https://sign.example.test";
const ENV_KEYS = [
  "APP_URL",
  "EMAIL_CAPTURE_DIR",
  "EMAIL_DRIVER",
  "OPERATOR_API_SECRET",
] as const;

let database: pg.Pool | undefined;
let replaced: pg.Pool | null = null;
let outbox = "";
let settingsBefore: Record<string, unknown> | null = null;
const envBefore: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
const createdEmails: string[] = [];
let routes: { accounts: { POST: Handler }; rotate: { POST: Handler } };

function db(): pg.Pool {
  assert.ok(database, "The test database did not open.");
  return database;
}

before(async () => {
  for (const key of ENV_KEYS) {
    envBefore[key] = process.env[key];
  }

  outbox = await mkdtemp(path.join(os.tmpdir(), "operator-outbox-"));
  process.env.APP_URL = APP_URL;
  process.env.EMAIL_CAPTURE_DIR = outbox;
  process.env.EMAIL_DRIVER = "capture";
  process.env.OPERATOR_API_SECRET = SECRET;

  database = await openTestDatabase();
  replaced = replaceDbPoolForTests(database);

  const existing = await database.query(
    "select signup_mode from public.app_settings where id",
  );

  settingsBefore = existing.rows[0] ?? null;
  // Sign-up is closed on an operator's install: the operator still makes
  // accounts.
  await database.query(
    `
      insert into public.app_settings (id, signup_mode, created_at, updated_at)
      values (true, 'closed', 1, 1)
      on conflict (id) do update set signup_mode = 'closed'
    `,
  );

  routes = {
    accounts: (await import("../app/api/operator/accounts/route.ts")) as never,
    rotate:
      (await import("../app/api/operator/accounts/[id]/rotate/route.ts")) as never,
  };
});

after(async () => {
  for (const key of ENV_KEYS) {
    if (envBefore[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = envBefore[key];
    }
  }

  await rm(outbox, { force: true, recursive: true });

  if (!database) {
    return;
  }

  const pool = database;

  try {
    if (settingsBefore) {
      await pool.query(
        "update public.app_settings set signup_mode = $1 where id",
        [settingsBefore.signup_mode],
      );
    } else {
      await pool.query("delete from public.app_settings where id");
    }

    await pool.query(`delete from public."user" where email = any($1)`, [
      createdEmails,
    ]);
  } finally {
    replaceDbPoolForTests(replaced ?? pool);
    await pool.end();
  }
});

function newEmail() {
  const email = `publisher-${randomUUID().slice(0, 8)}@example.test`;

  createdEmails.push(email);

  return email;
}

function call(
  handler: Handler,
  url: string,
  body: unknown,
  {
    authorization = `Bearer ${SECRET}`,
    ip = "198.51.100.7",
    params = {},
  }: {
    authorization?: string | null;
    ip?: string;
    params?: Record<string, string>;
  } = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-forwarded-for": ip,
  };

  if (authorization !== null) {
    headers.authorization = authorization;
  }

  return handler(
    new Request(`${APP_URL}${url}`, {
      body: JSON.stringify(body),
      headers,
      method: "POST",
    }),
    { params: Promise.resolve(params) },
  );
}

function provision(body: unknown, options?: Parameters<typeof call>[3]) {
  return call(routes.accounts.POST, "/api/operator/accounts", body, options);
}

function rotate(
  accountId: string,
  body: unknown,
  options?: Parameters<typeof call>[3],
) {
  return call(
    routes.rotate.POST,
    `/api/operator/accounts/${accountId}/rotate`,
    body,
    { ...options, params: { id: accountId } },
  );
}

type Provisioned = {
  accountId: string;
  apiKey: string;
  created: boolean;
  webhookEndpointId: string;
  webhookSecret: string;
};

async function liveOperatorKeys(userId: string) {
  const result = await db().query<{ id: string }>(
    `
      select id from public.api_keys
      where user_id = $1 and name = 'Operator' and revoked_at is null
    `,
    [userId],
  );

  return result.rows;
}

async function endpointsOf(userId: string) {
  const result = await db().query<{
    description: string;
    events: string[];
    id: string;
    url: string;
  }>(
    `
      select id, url, description, events from public.webhook_endpoints
      where owner_user_id = $1
    `,
    [userId],
  );

  return result.rows;
}

test("operator endpoint is off (404) when OPERATOR_API_SECRET is unset", async () => {
  delete process.env.OPERATOR_API_SECRET;

  try {
    const response = await provision({
      email: newEmail(),
      name: "Pat",
      webhookUrl: "https://hooks.example.test/x",
    });

    assert.equal(response.status, 404);
  } finally {
    process.env.OPERATOR_API_SECRET = SECRET;
  }
});

test("wrong or missing secret gets 401, compared in constant time, rate-limited per IP with the existing rate_limits", async () => {
  const ip = `203.0.113.${String(Math.floor(Math.random() * 200) + 1)}`;
  const body = {
    email: newEmail(),
    name: "Pat",
    webhookUrl: "https://hooks.example.test/x",
  };

  assert.equal(
    (await provision(body, { authorization: null, ip })).status,
    401,
  );
  assert.equal(
    (await provision(body, { authorization: "Bearer wrong", ip })).status,
    401,
  );
  assert.equal(
    (await rotate(randomUUID(), {}, { authorization: "Bearer wrong", ip }))
      .status,
    401,
  );

  let limited: Response | null = null;

  for (let attempt = 0; attempt < 80 && !limited; attempt += 1) {
    const response = await provision(body, {
      authorization: "Bearer wrong",
      ip,
    });

    if (response.status === 429) {
      limited = response;
    } else {
      assert.equal(response.status, 401);
    }
  }

  assert.ok(limited, "Wrong secrets from one address were never limited.");

  // The existing table, under the hashed key the limiter stores.
  const counted = await db().query(
    "select 1 from public.rate_limits where key = $1",
    [createHash("sha256").update(`operator:${ip}`).digest("hex")],
  );

  assert.ok(counted.rowCount && counted.rowCount > 0);
});

test("creates a verified non-admin account even when signup_mode is closed, emails a set-password link (capture outbox shows it to <email>)", async () => {
  const email = newEmail();
  const response = await provision({
    displayName: "Pat Press",
    email: email.toUpperCase(),
    name: "Pat Publisher",
    webhookUrl: "https://hooks.example.test/contracts/org-1",
  });

  assert.equal(response.status, 201);

  const result = (await response.json()) as Provisioned;

  assert.equal(result.created, true);
  assert.match(result.apiKey, /\S{20,}/);
  assert.match(result.webhookSecret, /\S{20,}/);

  const user = await db().query<{
    email: string;
    emailVerified: boolean;
    name: string;
    role: string;
  }>(
    `select email, "emailVerified", name, role from public."user" where id = $1`,
    [result.accountId],
  );

  assert.deepEqual(user.rows[0], {
    email,
    emailVerified: true,
    name: "Pat Publisher",
    role: "user",
  });

  // The key acts as that account.
  const principal = await authenticateApiKey(result.apiKey, db());

  assert.equal(principal?.user.id, result.accountId);

  const endpoints = await endpointsOf(result.accountId);

  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].id, result.webhookEndpointId);
  assert.equal(endpoints[0].description, "Operator");
  assert.equal(endpoints[0].events.length, 7);

  const branding = await db().query<{ display_name: string }>(
    "select display_name from public.account_branding where user_id = $1",
    [result.accountId],
  );

  assert.equal(branding.rows[0]?.display_name, "Pat Press");

  // The set-password email, and a token Better Auth's reset accepts.
  const files = await readdir(outbox);
  const messages = await Promise.all(
    files
      .filter((file) => file.endsWith(".json"))
      .map(
        async (file) =>
          JSON.parse(await readFile(path.join(outbox, file), "utf8")) as {
            subject: string;
            text: string;
            to: string[];
          },
      ),
  );
  const welcome = messages.find((message) => message.to.includes(email));

  assert.ok(welcome, "No set-password email was captured.");

  const link =
    /https:\/\/sign\.example\.test\/api\/auth\/reset-password\/([A-Za-z0-9_-]+)\?callbackURL=\S+/.exec(
      welcome.text,
    );

  assert.ok(link, "The email has no set-password link.");

  const token = await db().query<{ value: string }>(
    `
      select value from public.verification
      where identifier = $1 and "expiresAt" > now()
    `,
    [`reset-password:${link[1]}`],
  );

  assert.equal(token.rows[0]?.value, result.accountId);
});

test("provisioning the same email twice returns the same account and a fresh key", async () => {
  const email = newEmail();
  const body = {
    email,
    name: "Pat",
    webhookUrl: "https://hooks.example.test/contracts/org-2",
  };
  const first = (await (await provision(body)).json()) as Provisioned;
  const secondResponse = await provision(body);

  assert.equal(secondResponse.status, 201);

  const second = (await secondResponse.json()) as Provisioned;

  assert.equal(second.accountId, first.accountId);
  assert.equal(second.created, false);
  assert.notEqual(second.apiKey, first.apiKey);
  assert.equal(await authenticateApiKey(first.apiKey, db()), null);
  assert.equal(
    (await authenticateApiKey(second.apiKey, db()))?.user.id,
    first.accountId,
  );
  assert.equal((await liveOperatorKeys(first.accountId)).length, 1);

  const endpoints = await endpointsOf(first.accountId);

  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].id, second.webhookEndpointId);
});

test("refuses an email that belongs to an admin (409)", async () => {
  const email = newEmail();

  await db().query(
    `
      insert into public."user" (id, name, email, role, "emailVerified")
      values ($1, 'Admin', $2, 'admin', true)
    `,
    [randomUUID(), email],
  );

  const response = await provision({
    email,
    name: "Pat",
    webhookUrl: "https://hooks.example.test/x",
  });

  assert.equal(response.status, 409);
});

test("webhookUrl must be https (reuse parseWebhookUrl)", async () => {
  const email = newEmail();
  const response = await provision({
    email,
    name: "Pat",
    webhookUrl: "http://hooks.example.test/x",
  });

  assert.equal(response.status, 400);

  const user = await db().query(
    `select 1 from public."user" where email = $1`,
    [email],
  );

  assert.equal(user.rowCount, 0);
});

test("rotate gives a fresh key and endpoint and revokes the operator's earlier ones", async () => {
  const email = newEmail();
  const first = (await (
    await provision({
      email,
      name: "Pat",
      webhookUrl: "https://hooks.example.test/contracts/org-3",
    })
  ).json()) as Provisioned;

  const keepUrl = await rotate(first.accountId, {});

  assert.equal(keepUrl.status, 200);

  const rotated = (await keepUrl.json()) as Omit<
    Provisioned,
    "accountId" | "created"
  >;

  assert.equal(await authenticateApiKey(first.apiKey, db()), null);
  assert.equal(
    (await authenticateApiKey(rotated.apiKey, db()))?.user.id,
    first.accountId,
  );

  let endpoints = await endpointsOf(first.accountId);

  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].id, rotated.webhookEndpointId);
  assert.equal(endpoints[0].url, "https://hooks.example.test/contracts/org-3");

  const moved = await rotate(first.accountId, {
    webhookUrl: "https://hooks.example.test/contracts/moved",
  });

  assert.equal(moved.status, 200);
  endpoints = await endpointsOf(first.accountId);
  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].url, "https://hooks.example.test/contracts/moved");

  assert.equal((await rotate(randomUUID(), {})).status, 404);
});

test("audit trail records operator.account_provisioned / operator.credentials_rotated with the account id", async () => {
  const email = newEmail();
  const provisioned = (await (
    await provision({
      email,
      name: "Pat",
      webhookUrl: "https://hooks.example.test/contracts/org-4",
    })
  ).json()) as Provisioned;

  await rotate(provisioned.accountId, {});

  const events = await db().query<{ event: string; target_user_id: string }>(
    `
      select event, target_user_id from public.system_audit_events
      where target_user_id = $1 and event like 'operator_%'
      order by sequence
    `,
    [provisioned.accountId],
  );

  assert.deepEqual(
    events.rows.map((row) => row.event),
    ["operator_account_provisioned", "operator_credentials_rotated"],
  );
});

test("an account the operator did not make is refused (409) and cannot be rotated (404)", async () => {
  const email = newEmail();
  const userId = randomUUID();

  // Someone who signed up, or was made by an administrator.
  await db().query(
    `
      insert into public."user" (id, name, email, role, "emailVerified")
      values ($1, 'Own account', $2, 'user', false)
    `,
    [userId, email],
  );

  const response = await provision({
    email,
    name: "Pat",
    webhookUrl: "https://hooks.example.test/x",
  });

  assert.equal(response.status, 409);
  assert.equal(
    (
      await rotate(userId, {
        webhookUrl: "https://hooks.example.test/x",
      })
    ).status,
    404,
  );

  const keys = await db().query(
    "select 1 from public.api_keys where user_id = $1",
    [userId],
  );
  const user = await db().query<{ emailVerified: boolean }>(
    `select "emailVerified" from public."user" where id = $1`,
    [userId],
  );

  assert.equal(keys.rowCount, 0);
  assert.equal((await endpointsOf(userId)).length, 0);
  assert.equal(user.rows[0].emailVerified, false);
});

async function capturedTo(email: string) {
  const files = await readdir(outbox);
  const messages = await Promise.all(
    files
      .filter((file) => file.endsWith(".json"))
      .map(
        async (file) =>
          JSON.parse(await readFile(path.join(outbox, file), "utf8")) as {
            to: string[];
          },
      ),
  );

  return messages.filter((message) => message.to.includes(email));
}

test("provisioning calls that arrive together leave one working key and one endpoint", async () => {
  const email = newEmail();
  const body = {
    email,
    name: "Pat",
    webhookUrl: "https://hooks.example.test/contracts/org-race",
  };
  const first = (await (await provision(body)).json()) as Provisioned;
  const responses = await Promise.all([
    provision(body),
    provision(body),
    provision(body),
    rotate(first.accountId, {}),
    rotate(first.accountId, {}),
  ]);

  for (const response of responses) {
    assert.ok(
      [200, 201].includes(response.status),
      `${String(response.status)} ${await response.clone().text()}`,
    );
  }

  assert.equal((await liveOperatorKeys(first.accountId)).length, 1);
  assert.equal((await endpointsOf(first.accountId)).length, 1);
});

test("a retry after the set-password email failed sends it again", async () => {
  const { provisionAccount } = await import("./operator.ts");
  const email = newEmail();
  const body = {
    email,
    name: "Pat",
    webhookUrl: "https://hooks.example.test/contracts/org-mail",
  };

  await assert.rejects(
    provisionAccount(body, {
      database: db(),
      emailService: {
        send: () => Promise.reject(new Error("The mail service is down.")),
      } as never,
    }),
  );
  assert.equal((await capturedTo(email)).length, 0);

  const retry = await provision(body);

  assert.equal(retry.status, 201);
  assert.equal(((await retry.json()) as Provisioned).created, false);
  assert.equal((await capturedTo(email)).length, 1);
});
