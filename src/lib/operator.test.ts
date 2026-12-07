import assert from "node:assert/strict";
import test from "node:test";

import {
  OPERATOR_WEBHOOK_EVENTS,
  OperatorError,
  checkOperatorSecret,
  parseProvisionInput,
} from "./operator.ts";
import { getEnv } from "./utils/env.ts";

// The operator's provisioning call, as far as it is decided without a
// database: the secret, and what the body must hold. The calls themselves
// are in operator.dbtest.ts.

const SECRET = "operator-secret-that-is-long-enough-0123456789";

test("operator endpoint is off (404) when OPERATOR_API_SECRET is unset", () => {
  assert.equal(getEnv({}).internal.operatorApiSecret, undefined);
  assert.equal(
    getEnv({ OPERATOR_API_SECRET: "  " }).internal.operatorApiSecret,
    undefined,
  );
  assert.equal(
    getEnv({ OPERATOR_API_SECRET: SECRET }).internal.operatorApiSecret,
    SECRET,
  );
});

test("wrong or missing secret gets 401, compared in constant time", () => {
  assert.equal(checkOperatorSecret(`Bearer ${SECRET}`, SECRET), true);
  assert.equal(checkOperatorSecret(null, SECRET), false);
  assert.equal(checkOperatorSecret("", SECRET), false);
  assert.equal(checkOperatorSecret(`Bearer ${SECRET}x`, SECRET), false);
  assert.equal(checkOperatorSecret("Bearer short", SECRET), false);
  assert.equal(checkOperatorSecret(SECRET, SECRET), false);
  assert.equal(checkOperatorSecret(`Basic ${SECRET}`, SECRET), false);
});

test("webhookUrl must be https (reuse parseWebhookUrl)", () => {
  const body = {
    email: "Publisher@Example.test ",
    name: "Pat Publisher",
    webhookUrl: "https://hooks.example.test/contracts",
  };

  assert.deepEqual(parseProvisionInput(body, {}), {
    brandColor: null,
    displayName: null,
    email: "publisher@example.test",
    name: "Pat Publisher",
    webhookUrl: "https://hooks.example.test/contracts",
  });

  assert.throws(
    () =>
      parseProvisionInput(
        { ...body, webhookUrl: "http://hooks.example.test/contracts" },
        {},
      ),
    (error: unknown) =>
      error instanceof OperatorError && error.statusCode === 400,
  );
  assert.throws(
    () => parseProvisionInput({ ...body, webhookUrl: undefined }, {}),
    OperatorError,
  );
});

test("the body must name a person with a real email address", () => {
  const body = {
    email: "publisher@example.test",
    name: "Pat",
    webhookUrl: "https://hooks.example.test/contracts",
  };

  for (const broken of [
    { ...body, email: "not-an-email" },
    { ...body, name: "  " },
    { ...body, name: "x".repeat(121) },
    { ...body, brandColor: "red" },
    null,
    [],
  ]) {
    assert.throws(() => parseProvisionInput(broken, {}), OperatorError);
  }

  assert.deepEqual(
    parseProvisionInput(
      { ...body, brandColor: "#AA3300", displayName: "Pat Press" },
      {},
    ),
    {
      brandColor: "#aa3300",
      displayName: "Pat Press",
      email: "publisher@example.test",
      name: "Pat",
      webhookUrl: "https://hooks.example.test/contracts",
    },
  );
});

test("a logo is not fetched from a URL: the account uploads it in Settings", () => {
  assert.throws(
    () =>
      parseProvisionInput(
        {
          email: "publisher@example.test",
          logoUrl: "https://cdn.example.test/logo.png",
          name: "Pat",
          webhookUrl: "https://hooks.example.test/contracts",
        },
        {},
      ),
    (error: unknown) =>
      error instanceof OperatorError &&
      error.statusCode === 400 &&
      /logo/i.test(error.message),
  );
});

test("the operator's endpoint gets every envelope and signer event", () => {
  assert.deepEqual(OPERATOR_WEBHOOK_EVENTS, [
    "envelope.sent",
    "signer.viewed",
    "signer.signed",
    "envelope.completed",
    "envelope.declined",
    "envelope.voided",
    "envelope.expired",
  ]);
});
