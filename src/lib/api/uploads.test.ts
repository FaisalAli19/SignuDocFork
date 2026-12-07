import assert from "node:assert/strict";
import { test } from "node:test";

import { UploadSizeError } from "../services/storage/s3-presign.ts";
import { issueApiUpload, pendingUploadKeyFor } from "./uploads.ts";

const USER = "4f7d0a9e-0d0b-4a43-9b8a-1f1d7e8f2a10";

test("an upload goes to the account's own pending folder, PDFs only", async () => {
  const issued: unknown[] = [];
  const presigned: unknown[] = [];
  const upload = await issueApiUpload(USER, {
    issueToken: async (options) => {
      issued.push(options);
      return { clientSigningToken: "c", delegationToken: "d" } as never;
    },
    now: Date.UTC(2026, 10, 17, 12),
    presign: (async (_token: unknown, options: unknown) => {
      presigned.push(options);
      return { presignedUrl: "https://blob.example/upload?sig=1" };
    }) as never,
  });

  assert.equal(upload.method, "PUT");
  assert.equal(upload.url, "https://blob.example/upload?sig=1");
  assert.equal(upload.expiresAt, "2026-11-17T12:10:00.000Z");
  assert.equal(
    pendingUploadKeyFor(USER, upload.uploadId),
    `uploads/${USER}/${upload.uploadId}.pdf`,
  );
  assert.deepEqual(
    (issued[0] as { allowedContentTypes: string[] }).allowedContentTypes,
    ["application/pdf"],
  );
  assert.equal((presigned[0] as { access: string }).access, "private");
  assert.equal(
    (presigned[0] as { allowOverwrite: boolean }).allowOverwrite,
    false,
  );
});

test("an upload id that is not ours does not name a file", () => {
  assert.equal(pendingUploadKeyFor(USER, "../../etc/passwd"), null);
  assert.equal(pendingUploadKeyFor(USER, "not-a-uuid"), null);
});

const S3_ENV = {
  S3_ACCESS_KEY_ID: "access-key",
  S3_BUCKET: "documents",
  S3_ENDPOINT: "https://example-account.r2.cloudflarestorage.com",
  S3_SECRET_ACCESS_KEY: "secret-key",
  STORAGE_DRIVER: "s3",
};

test("on S3 storage an upload is a presigned PUT into the pending folder", async () => {
  const upload = await issueApiUpload(USER, {
    env: S3_ENV,
    now: Date.UTC(2026, 11, 7, 12),
    size: 1234,
  });

  assert.deepEqual(Object.keys(upload).sort(), [
    "expiresAt",
    "headers",
    "maxBytes",
    "method",
    "uploadId",
    "url",
  ]);
  assert.equal(upload.method, "PUT");
  assert.deepEqual(upload.headers, {
    "content-length": "1234",
    "content-type": "application/pdf",
  });
  assert.equal(upload.expiresAt, "2026-12-07T12:10:00.000Z");

  const url = new URL(upload.url);

  assert.equal(
    url.pathname,
    `/documents/${pendingUploadKeyFor(USER, upload.uploadId)}`,
  );
});

test("on S3 storage an upload needs its size", async () => {
  await assert.rejects(issueApiUpload(USER, { env: S3_ENV }), UploadSizeError);
});
