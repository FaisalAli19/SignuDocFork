import assert from "node:assert/strict";
import { test } from "node:test";

import { s3UploadSource } from "./driver.ts";
import { createS3PresignedUpload } from "./s3-presign.ts";

const env = {
  S3_ACCESS_KEY_ID: "access-key",
  S3_BUCKET: "documents",
  S3_ENDPOINT: "https://example-account.r2.cloudflarestorage.com",
  S3_SECRET_ACCESS_KEY: "secret-key",
  STORAGE_DRIVER: "s3",
};
const PATHNAME = "uploads/user_abc123/3f0e9a2c-5b7d-4e1f-8a6b-0c9d8e7f6a5b.pdf";
const BLOB_UPLOAD_LIFETIME_SECONDS = 10 * 60;

test("s3 direct upload issues a presigned PUT limited to the pathname and PDF type", async () => {
  const upload = await createS3PresignedUpload({
    env,
    expiresInSeconds: BLOB_UPLOAD_LIFETIME_SECONDS,
    now: Date.UTC(2026, 11, 7, 12),
    pathname: PATHNAME,
  });
  const url = new URL(upload.url);

  assert.equal(upload.method, "PUT");
  assert.deepEqual(upload.headers, { "content-type": "application/pdf" });
  assert.equal(upload.expiresAt, "2026-12-07T12:10:00.000Z");
  assert.equal(url.origin, "https://example-account.r2.cloudflarestorage.com");
  assert.equal(url.pathname, `/documents/${PATHNAME}`);
  assert.ok(
    Number(url.searchParams.get("X-Amz-Expires")) <=
      BLOB_UPLOAD_LIFETIME_SECONDS,
  );
  assert.ok(
    url.searchParams
      .get("X-Amz-SignedHeaders")
      ?.split(";")
      .includes("content-type"),
  );
  assert.equal(url.searchParams.get("X-Amz-Date"), "20261207T120000Z");
});

test("s3 direct upload refuses a lifetime longer than the Blob one", async () => {
  await assert.rejects(
    createS3PresignedUpload({
      env,
      expiresInSeconds: BLOB_UPLOAD_LIFETIME_SECONDS + 1,
      pathname: PATHNAME,
    }),
    /lifetime/,
  );
});

test("s3UploadSource allows the bucket path only", () => {
  assert.equal(
    s3UploadSource(env),
    "https://example-account.r2.cloudflarestorage.com/documents/",
  );
  assert.equal(
    s3UploadSource({ ...env, S3_ENDPOINT: "https://minio.example.test/" }),
    "https://minio.example.test/documents/",
  );
  assert.equal(s3UploadSource({ S3_BUCKET: "documents" }), null);
});
