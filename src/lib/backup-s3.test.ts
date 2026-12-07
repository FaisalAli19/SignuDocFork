import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

import {
  isBackupStoreTheAppStore,
  readBackupSettings,
  resolveBackupSource,
} from "./backup.ts";
import { createS3BackupStore } from "./backup-s3.ts";
import { type S3Like } from "./services/storage/s3.ts";

const S3_ENV = {
  S3_ACCESS_KEY_ID: "access-key",
  S3_BUCKET: "documents",
  S3_ENDPOINT: "https://example-account.r2.cloudflarestorage.com",
  S3_SECRET_ACCESS_KEY: "secret-key",
  STORAGE_DRIVER: "s3",
};

function s3Error(name: string, httpStatusCode: number) {
  return Object.assign(new Error(name), {
    $metadata: { httpStatusCode },
    name,
  });
}

function inputOf(command: unknown) {
  return (command as { input: Record<string, unknown> }).input;
}

test("backups go to an S3 bucket when BACKUP_S3_BUCKET is set", () => {
  assert.deepEqual(
    readBackupSettings({ ...S3_ENV, BACKUP_S3_BUCKET: " backups " }),
    { bucket: "backups", keepDays: 30, store: "s3" },
  );
  assert.equal(
    readBackupSettings({
      ...S3_ENV,
      BACKUP_KEEP_DAYS: "7",
      BACKUP_S3_BUCKET: "backups",
    })?.keepDays,
    7,
  );
  // The Blob settings are unchanged when no bucket is named.
  assert.deepEqual(
    readBackupSettings({ BACKUP_BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_B_x" }),
    { keepDays: 30, token: "vercel_blob_rw_B_x" },
  );
});

test("a backup bucket that is the app's own bucket is caught", () => {
  const settings = { bucket: "documents", keepDays: 30, store: "s3" } as const;

  assert.equal(isBackupStoreTheAppStore(settings, S3_ENV), true);
  assert.equal(
    isBackupStoreTheAppStore({ ...settings, bucket: "backups" }, S3_ENV),
    false,
  );
});

test("the backup reads from the store the app keeps its files in", () => {
  assert.equal(resolveBackupSource(S3_ENV), "s3");
  assert.equal(
    resolveBackupSource({ BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_A_x" }),
    "blob",
  );
  assert.equal(resolveBackupSource({}), null);
});

test("list pages through the continuation token", async () => {
  const commands: unknown[] = [];
  const client: S3Like = {
    async send(command) {
      commands.push(command);

      const token = inputOf(command).ContinuationToken;

      return token === undefined
        ? {
            Contents: [
              {
                Key: "database/a.ndjson.gz",
                LastModified: new Date("2026-12-01T00:00:00Z"),
                Size: 10,
              },
            ],
            IsTruncated: true,
            NextContinuationToken: "page-2",
          }
        : {
            Contents: [
              {
                Key: "database/b.ndjson.gz",
                LastModified: new Date("2026-12-02T00:00:00Z"),
                Size: 20,
              },
            ],
            IsTruncated: false,
          };
    },
  };
  const store = createS3BackupStore("backups", S3_ENV, { client });

  const first = await store.list({ prefix: "database/" });

  assert.deepEqual(first, {
    blobs: [
      {
        pathname: "database/a.ndjson.gz",
        size: 10,
        uploadedAt: new Date("2026-12-01T00:00:00Z"),
      },
    ],
    cursor: "page-2",
    hasMore: true,
  });

  const second = await store.list({
    cursor: first.cursor,
    prefix: "database/",
  });

  assert.equal(second.hasMore, false);
  assert.equal(second.blobs[0]?.pathname, "database/b.ndjson.gz");
  assert.ok(commands[0] instanceof ListObjectsV2Command);
  assert.equal(inputOf(commands[0]).Bucket, "backups");
  assert.equal(inputOf(commands[0]).Prefix, "database/");
  assert.equal(inputOf(commands[1]).ContinuationToken, "page-2");
});

test("get of a missing key returns null", async () => {
  const client: S3Like = {
    async send(command) {
      assert.ok(command instanceof GetObjectCommand);
      throw s3Error("NoSuchKey", 404);
    },
  };
  const store = createS3BackupStore("backups", S3_ENV, { client });

  assert.equal(await store.get("manifest.json"), null);
});

test("get returns the stream and content type", async () => {
  const client: S3Like = {
    async send() {
      return {
        Body: {
          transformToWebStream() {
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("{}"));
                controller.close();
              },
            });
          },
        },
        ContentType: "application/json",
      };
    },
  };
  const store = createS3BackupStore("backups", S3_ENV, { client });
  const found = await store.get("manifest.json");

  assert.equal(found?.contentType, "application/json");
  assert.equal(await new Response(found?.stream).text(), "{}");
});

test("delete removes keys in batches of at most 1000 and skips an empty list", async () => {
  const commands: unknown[] = [];
  const client: S3Like = {
    async send(command) {
      commands.push(command);
      return { Errors: [] };
    },
  };
  const store = createS3BackupStore("backups", S3_ENV, { client });

  await store.delete([]);
  assert.equal(commands.length, 0);

  await store.delete(
    Array.from({ length: 1001 }, (_, index) => `files/${String(index)}.pdf`),
  );

  assert.equal(commands.length, 2);
  assert.ok(commands[0] instanceof DeleteObjectsCommand);

  const firstBatch = inputOf(commands[0]).Delete as {
    Objects: Array<{ Key: string }>;
  };

  assert.equal(firstBatch.Objects.length, 1000);
  assert.equal(
    (inputOf(commands[1]).Delete as { Objects: unknown[] }).Objects.length,
    1,
  );
});

test("delete fails when the store reports keys it could not delete", async () => {
  const client: S3Like = {
    async send() {
      return { Errors: [{ Code: "AccessDenied", Key: "files/a.pdf" }] };
    },
  };
  const store = createS3BackupStore("backups", S3_ENV, { client });

  await assert.rejects(store.delete(["files/a.pdf"]), /files\/a\.pdf/);
});

test("put sends a buffer as one object and hands a stream to the multipart upload", async () => {
  const commands: unknown[] = [];
  const streamed: Array<{ contentType: string; key: string }> = [];
  const client: S3Like = {
    async send(command) {
      commands.push(command);
      return {};
    },
  };
  const store = createS3BackupStore("backups", S3_ENV, {
    client,
    uploadStream: async ({ body, contentType, key }) => {
      await new Response(body as ReadableStream).arrayBuffer();
      streamed.push({ contentType, key });
    },
  });

  await store.put("manifest.json", "{}", { contentType: "application/json" });
  await store.put(
    "database/a.ndjson.gz",
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    }),
    { contentType: "application/gzip" },
  );

  assert.equal(commands.length, 1);
  assert.ok(commands[0] instanceof PutObjectCommand);
  assert.equal(inputOf(commands[0]).Bucket, "backups");
  assert.equal(inputOf(commands[0]).Key, "manifest.json");
  assert.equal(inputOf(commands[0]).ContentType, "application/json");
  assert.deepEqual(streamed, [
    { contentType: "application/gzip", key: "database/a.ndjson.gz" },
  ]);
});
