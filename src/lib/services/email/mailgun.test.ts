import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createEmailService,
  fitsAsAttachments,
  isEmailNotConnectedError,
  resolveEmailDriver,
  type TransactionalEmailMessage,
} from "../email.ts";
import {
  createMailgunEmailService,
  MAILGUN_MAX_ATTACHMENT_BYTES,
} from "./mailgun.ts";

const env = {
  EMAIL_DRIVER: "mailgun",
  MAILGUN_API_KEY: "key-test",
  MAILGUN_DOMAIN: "mg.example.test",
};

const addresses = async () => ({
  senderAddress: "Acme Press <sign@mg.example.test>",
  supportAddress: "help@example.test",
});

const message: TransactionalEmailMessage = {
  htmlBody: "<p>Please sign</p>",
  subject: "Please sign",
  template: "signing_invitation",
  textBody: "Please sign",
  to: "signer@example.test",
};

type Call = { body: FormData; headers: Headers; method: string; url: string };

function fakeFetch(responses: Array<() => Response>) {
  const calls: Call[] = [];
  let index = 0;
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      body: init?.body as FormData,
      headers: new Headers(init?.headers),
      method: init?.method ?? "GET",
      url: String(url),
    });

    const respond = responses[Math.min(index, responses.length - 1)]!;

    index += 1;

    return respond();
  };

  return { calls, fetchImpl: fetchImpl as typeof fetch };
}

function ok(id = "<20261207.1@mg.example.test>") {
  return () =>
    Response.json({ id, message: "Queued. Thank you." }, { status: 200 });
}

test("EMAIL_DRIVER=mailgun selects the Mailgun driver", () => {
  assert.equal(resolveEmailDriver({ EMAIL_DRIVER: "mailgun" }), "mailgun");
  assert.throws(
    () => resolveEmailDriver({ EMAIL_DRIVER: "smtp" }),
    /"resend", "mailgun" or "capture"/,
  );
});

test("send posts the message as form data to the domain's messages endpoint", async () => {
  const { calls, fetchImpl } = fakeFetch([ok()]);
  const service = createMailgunEmailService({
    env,
    fetchImpl,
    resolveAddresses: addresses,
  });

  const result = await service.send(
    {
      ...message,
      attachments: [
        {
          content: new Uint8Array([1, 2, 3]),
          contentType: "application/pdf",
          filename: "signed.pdf",
        },
        {
          content: new Uint8Array([4]),
          contentType: "application/pdf",
          filename: "certificate.pdf",
        },
      ],
    },
    { idempotencyKey: "completion/env_1/0" },
  );

  assert.deepEqual(result, {
    accepted: ["signer@example.test"],
    messageId: "<20261207.1@mg.example.test>",
    rejected: [],
  });
  assert.equal(calls.length, 1);

  const [call] = calls;

  assert.equal(call!.method, "POST");
  assert.equal(
    call!.url,
    "https://api.mailgun.net/v3/mg.example.test/messages",
  );
  assert.equal(
    call!.headers.get("authorization"),
    `Basic ${Buffer.from("api:key-test").toString("base64")}`,
  );

  const form = call!.body;

  assert.ok(form instanceof FormData);
  assert.equal(form.get("from"), "Acme Press <sign@mg.example.test>");
  assert.equal(form.get("to"), "signer@example.test");
  assert.equal(form.get("subject"), "Please sign");
  assert.equal(form.get("text"), "Please sign");
  assert.equal(form.get("html"), "<p>Please sign</p>");
  assert.equal(form.get("h:Reply-To"), "help@example.test");
  assert.equal(form.get("o:tag"), "signing_invitation");
  assert.equal(form.get("v:idempotency-key"), "completion/env_1/0");

  const files = form.getAll("attachment") as File[];

  assert.deepEqual(
    files.map((file) => [file.name, file.type, file.size]),
    [
      ["signed.pdf", "application/pdf", 3],
      ["certificate.pdf", "application/pdf", 1],
    ],
  );
});

test("a message's own reply-to wins, and no idempotency key means no variable", async () => {
  const { calls, fetchImpl } = fakeFetch([ok()]);
  const service = createMailgunEmailService({
    env,
    fetchImpl,
    resolveAddresses: addresses,
  });

  await service.send({ ...message, replyTo: "sender@example.test" });

  assert.equal(calls[0]!.body.get("h:Reply-To"), "sender@example.test");
  assert.equal(calls[0]!.body.get("v:idempotency-key"), null);
  assert.equal(calls[0]!.body.getAll("attachment").length, 0);
});

test("the EU region uses Mailgun's EU endpoint", async () => {
  const { calls, fetchImpl } = fakeFetch([ok()]);
  const service = createMailgunEmailService({
    env: { ...env, MAILGUN_REGION: "eu" },
    fetchImpl,
    resolveAddresses: addresses,
  });

  await service.send(message);

  assert.equal(
    calls[0]!.url,
    "https://api.eu.mailgun.net/v3/mg.example.test/messages",
  );
});

test("a message turned away for rate is sent again after the wait Mailgun names", async () => {
  const waits: number[] = [];
  const { calls, fetchImpl } = fakeFetch([
    () =>
      new Response("Too many requests", {
        headers: { "retry-after": "2" },
        status: 429,
      }),
    ok(),
  ]);
  const service = createMailgunEmailService({
    env,
    fetchImpl,
    resolveAddresses: addresses,
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });

  const result = await service.send(message);

  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [2000]);
  assert.equal(result.messageId, "<20261207.1@mg.example.test>");
});

test("a rate limit that does not clear is reported after the same tries as Resend", async () => {
  const waits: number[] = [];
  const { calls, fetchImpl } = fakeFetch([
    () => new Response("Too many requests", { status: 429 }),
  ]);
  const service = createMailgunEmailService({
    env,
    fetchImpl,
    resolveAddresses: addresses,
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });

  await assert.rejects(service.send(message), /429/);
  assert.equal(calls.length, 4);
  assert.deepEqual(waits, [1000, 1000, 1000]);
});

test("a key Mailgun refuses is reported as email not being connected", async () => {
  for (const status of [401, 403]) {
    const { fetchImpl } = fakeFetch([
      () => new Response("Forbidden", { status }),
    ]);
    const service = createMailgunEmailService({
      env,
      fetchImpl,
      resolveAddresses: addresses,
    });

    await assert.rejects(service.send(message), (error) =>
      isEmailNotConnectedError(error),
    );
  }
});

test("any other refusal names Mailgun's reason", async () => {
  const { fetchImpl } = fakeFetch([
    () =>
      Response.json(
        { message: "'to' parameter is not a valid address" },
        {
          status: 400,
        },
      ),
  ]);
  const service = createMailgunEmailService({
    env,
    fetchImpl,
    resolveAddresses: addresses,
  });

  await assert.rejects(service.send(message), /not a valid address/);
});

test("sendBatch sends one request per message and keeps their order", async () => {
  const { calls, fetchImpl } = fakeFetch([ok("<a>"), ok("<b>"), ok("<c>")]);
  const service = createMailgunEmailService({
    env,
    fetchImpl,
    resolveAddresses: addresses,
  });

  const results = await service.sendBatch([
    { ...message, to: "a@example.test" },
    { ...message, to: "b@example.test" },
    { ...message, to: "c@example.test" },
  ]);

  assert.deepEqual(
    calls.map((call) => call.body.get("to")),
    ["a@example.test", "b@example.test", "c@example.test"],
  );
  assert.deepEqual(
    results.map((result) => [result.accepted[0], result.messageId]),
    [
      ["a@example.test", "<a>"],
      ["b@example.test", "<b>"],
      ["c@example.test", "<c>"],
    ],
  );
  assert.deepEqual(await service.sendBatch([]), []);
});

test("Mailgun needs its key and domain", () => {
  assert.throws(
    () =>
      createMailgunEmailService({
        env: { EMAIL_DRIVER: "mailgun" },
        resolveAddresses: addresses,
      }),
    (error: unknown) =>
      isEmailNotConnectedError(error) &&
      /MAILGUN_API_KEY/.test(String(error)) &&
      /MAILGUN_DOMAIN/.test(String(error)),
  );
  assert.throws(() => createEmailService({ env: { EMAIL_DRIVER: "mailgun" } }));
});

test("createEmailService returns the Mailgun service for that driver", async () => {
  const { calls, fetchImpl } = fakeFetch([ok()]);
  const service = createEmailService({
    env,
    fetchImpl,
    resolveAddresses: addresses,
  });

  await service.send(message);

  assert.equal(calls.length, 1);
});

test("attachments must fit Mailgun's smaller message limit on Mailgun", () => {
  const justOver = [
    {
      content: new Uint8Array(MAILGUN_MAX_ATTACHMENT_BYTES + 1),
      contentType: "application/pdf",
      filename: "big.pdf",
    },
  ];

  assert.equal(fitsAsAttachments(justOver, env), false);
  assert.equal(fitsAsAttachments(justOver, { RESEND_API_KEY: "re_x" }), true);
});
