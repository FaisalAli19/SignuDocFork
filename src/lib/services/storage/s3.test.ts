import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

import { ServiceConfigurationError } from "../service-config.ts";
import { resolveStorageDriver, supportsDirectUploads } from "./driver.ts";
import { createS3StorageService, readS3Config, type S3Like } from "./s3.ts";
import { StorageObjectNotFoundError } from "./types.ts";

const env = {
  S3_ACCESS_KEY_ID: "access-key",
  S3_BUCKET: "documents",
  S3_ENDPOINT: "https://example-account.r2.cloudflarestorage.com",
  S3_SECRET_ACCESS_KEY: "secret-key",
  STORAGE_DRIVER: "s3",
};

type Stored = { body: Uint8Array; contentType: string };

function s3Error(name: string, httpStatusCode: number) {
  return Object.assign(new Error(name), {
    $metadata: { httpStatusCode },
    name,
  });
}

// An in-memory stand-in for the S3 client that records every command sent.
function createFakeS3(options: { rejectPutWith?: Error } = {}) {
  const objects = new Map<string, Stored>();
  const commands: unknown[] = [];
  const client: S3Like = {
    async send(command: unknown) {
      commands.push(command);

      const input = (command as { input: Record<string, unknown> }).input;
      const key = input.Key as string;

      if (command instanceof PutObjectCommand) {
        if (options.rejectPutWith) {
          throw options.rejectPutWith;
        }

        if (input.IfNoneMatch === "*" && objects.has(key)) {
          throw s3Error("PreconditionFailed", 412);
        }

        objects.set(key, {
          body: input.Body as Uint8Array,
          contentType: input.ContentType as string,
        });

        return { ETag: '"etag"' };
      }

      if (command instanceof DeleteObjectCommand) {
        objects.delete(key);

        return {};
      }

      const stored = objects.get(key);

      if (command instanceof HeadObjectCommand) {
        if (!stored) {
          throw s3Error("NotFound", 404);
        }

        return {
          ContentLength: stored.body.byteLength,
          ContentType: stored.contentType,
          ETag: '"etag"',
        };
      }

      if (command instanceof GetObjectCommand) {
        if (!stored) {
          throw s3Error("NoSuchKey", 404);
        }

        return {
          Body: {
            async transformToByteArray() {
              return stored.body;
            },
            transformToWebStream() {
              return new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(stored.body);
                  controller.close();
                },
              });
            },
          },
          ContentLength: stored.body.byteLength,
          ContentType: stored.contentType,
          ETag: '"etag"',
        };
      }

      throw new Error("Unexpected command");
    },
  };

  return { client, commands, objects };
}

const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

test("STORAGE_DRIVER=s3 selects the S3 driver", () => {
  assert.equal(resolveStorageDriver({ STORAGE_DRIVER: "s3" }), "s3");
  assert.equal(resolveStorageDriver({ STORAGE_DRIVER: "S3" }), "s3");
  assert.throws(
    () => resolveStorageDriver({ STORAGE_DRIVER: "ftp" }),
    /"blob", "local" or "s3"/,
  );
  // Direct uploads to S3 come with Task 2; until then larger PDFs go through
  // the app.
  assert.equal(supportsDirectUploads({ STORAGE_DRIVER: "s3" }), false);
});

test("readS3Config names every missing variable", () => {
  assert.throws(
    () => readS3Config({}),
    (error: unknown) =>
      error instanceof ServiceConfigurationError &&
      /S3_ENDPOINT/.test(error.message) &&
      /S3_BUCKET/.test(error.message) &&
      /S3_ACCESS_KEY_ID/.test(error.message) &&
      /S3_SECRET_ACCESS_KEY/.test(error.message),
  );
});

test("readS3Config defaults the region to auto", () => {
  assert.deepEqual(readS3Config(env), {
    accessKeyId: "access-key",
    bucket: "documents",
    endpoint: "https://example-account.r2.cloudflarestorage.com",
    region: "auto",
    secretAccessKey: "secret-key",
  });
  assert.equal(
    readS3Config({ ...env, S3_REGION: "eu-west-1" }).region,
    "eu-west-1",
  );
});

test("putObject sends the bucket, key and content type", async () => {
  const { client, commands } = createFakeS3();
  const storage = createS3StorageService({ client, env });

  const ref = await storage.putObject({
    body: pdf,
    contentType: "application/pdf",
    key: "/a.pdf",
  });

  assert.deepEqual(ref, { bucketName: "documents", key: "a.pdf" });
  assert.equal(commands.length, 1);
  assert.ok(commands[0] instanceof PutObjectCommand);

  const input = (commands[0] as PutObjectCommand).input;

  assert.equal(input.Bucket, "documents");
  assert.equal(input.Key, "a.pdf");
  assert.equal(input.ContentType, "application/pdf");
  assert.equal(input.IfNoneMatch, undefined);
});

test("putObject with keepExisting keeps what is already stored", async () => {
  const { client, commands, objects } = createFakeS3();
  const storage = createS3StorageService({ client, env });
  const first = new Uint8Array([1]);

  await storage.putObject({
    body: first,
    contentType: "application/pdf",
    key: "a.pdf",
  });
  await storage.putObject({
    body: new Uint8Array([2]),
    contentType: "application/pdf",
    key: "a.pdf",
    keepExisting: true,
  });

  assert.equal((commands[1] as PutObjectCommand).input.IfNoneMatch, "*");
  assert.deepEqual(objects.get("a.pdf")?.body, first);
});

test("putObject with keepExisting still fails when nothing is stored", async () => {
  const { client } = createFakeS3({
    rejectPutWith: s3Error("PreconditionFailed", 412),
  });
  const storage = createS3StorageService({ client, env });

  await assert.rejects(
    storage.putObject({
      body: pdf,
      contentType: "application/pdf",
      key: "a.pdf",
      keepExisting: true,
    }),
    /PreconditionFailed/,
  );
});

test("getObject reads the whole object", async () => {
  const { client } = createFakeS3();
  const storage = createS3StorageService({ client, env });

  await storage.putObject({
    body: pdf,
    contentType: "application/pdf",
    key: "a.pdf",
  });

  const object = await storage.getObject("a.pdf");

  assert.deepEqual(object.body, pdf);
  assert.equal(object.contentLength, 4);
  assert.equal(object.contentType, "application/pdf");
  assert.equal(object.bucketName, "documents");
});

test("getObject of a missing key throws StorageObjectNotFoundError", async () => {
  const { client } = createFakeS3();
  const storage = createS3StorageService({ client, env });

  await assert.rejects(
    storage.getObject("missing.pdf"),
    StorageObjectNotFoundError,
  );
  await assert.rejects(
    storage.getObjectStream("missing.pdf"),
    StorageObjectNotFoundError,
  );
});

test("getObjectStream returns a stream and its length", async () => {
  const { client } = createFakeS3();
  const storage = createS3StorageService({ client, env });

  await storage.putObject({
    body: pdf,
    contentType: "application/pdf",
    key: "a.pdf",
  });

  const object = await storage.getObjectStream("a.pdf");

  assert.ok(object.stream instanceof ReadableStream);
  assert.equal(object.contentLength, 4);
  assert.deepEqual(
    new Uint8Array(await new Response(object.stream).arrayBuffer()),
    pdf,
  );
});

test("headObject reports whether the object exists", async () => {
  const { client } = createFakeS3();
  const storage = createS3StorageService({ client, env });

  assert.deepEqual(await storage.headObject("a.pdf"), {
    bucketName: "documents",
    exists: false,
    key: "a.pdf",
  });

  await storage.putObject({
    body: pdf,
    contentType: "application/pdf",
    key: "a.pdf",
  });

  const head = await storage.headObject("a.pdf");

  assert.equal(head.exists, true);
  assert.equal(head.contentLength, 4);
  assert.equal(head.contentType, "application/pdf");
});

test("headObject passes through errors other than not found", async () => {
  const client: S3Like = {
    async send() {
      throw s3Error("AccessDenied", 403);
    },
  };
  const storage = createS3StorageService({ client, env });

  await assert.rejects(storage.headObject("a.pdf"), /AccessDenied/);
});

test("deleteObject sends a delete for the key", async () => {
  const { client, commands } = createFakeS3();
  const storage = createS3StorageService({ client, env });

  await storage.deleteObject("a.pdf");

  assert.ok(commands[0] instanceof DeleteObjectCommand);
  assert.equal((commands[0] as DeleteObjectCommand).input.Key, "a.pdf");
});
