import { randomUUID } from "node:crypto";

import {
  issueSignedToken,
  presignUrl,
  type IssuedSignedToken,
} from "@vercel/blob";

import { resolveStorageDriver } from "../services/storage/driver.ts";
import { createS3PresignedUpload } from "../services/storage/s3-presign.ts";
import {
  buildPendingUploadPrefix,
  isPendingUploadKey,
} from "../services/storage-keys.ts";
import { MAX_UPLOAD_SIZE_BYTES } from "../types/domain.ts";
import { type EnvSource } from "../utils/env.ts";

// Large PDFs for the API. A request to a Vercel Function is capped at
// 4.5 MB, so a bigger file goes straight to Vercel Blob: the API hands out a
// signed URL good for one PUT of one PDF, the caller uploads to it, and then
// names the upload when it creates the envelope. The file is read back and
// checked like any other upload. One that is never used is deleted by Blob
// after a day. This is the same signed-URL mechanism the web app's upload
// page uses. On S3 storage the URL is an S3 presigned PUT instead, with the
// same shape.

const UPLOAD_URL_LIFETIME_MS = 10 * 60 * 1000;
const PENDING_UPLOAD_TTL_DAYS = 1;

type IssueToken = (options: {
  allowedContentTypes: string[];
  maximumSizeInBytes: number;
  operations: ["put"];
  pathname: string;
  validUntil: number;
}) => Promise<IssuedSignedToken>;

type Presign = typeof presignUrl;

export type ApiUpload = {
  expiresAt: string;
  headers: Record<string, string>;
  maxBytes: number;
  method: "PUT";
  uploadId: string;
  url: string;
};

export function pendingUploadKeyFor(
  userId: string,
  uploadId: string,
): string | null {
  const key = `${buildPendingUploadPrefix(userId)}${uploadId}.pdf`;

  return isPendingUploadKey(key, userId) ? key : null;
}

export async function issueApiUpload(
  userId: string,
  {
    env = process.env,
    issueToken = issueSignedToken,
    now = Date.now(),
    presign = presignUrl,
    size,
  }: {
    env?: EnvSource;
    issueToken?: IssueToken;
    now?: number;
    presign?: Presign;
    /**
     * The PDF's size in bytes. Required on S3 storage, where it is signed
     * into the URL; Blob enforces the limit itself and ignores it.
     */
    size?: number;
  } = {},
): Promise<ApiUpload> {
  const uploadId = randomUUID();
  const pathname = pendingUploadKeyFor(userId, uploadId);

  if (!pathname) {
    throw new Error("Could not build an upload path for this account.");
  }

  if (resolveStorageDriver(env) === "s3") {
    const upload = await createS3PresignedUpload({
      contentLength: size as number,
      env,
      expiresInSeconds: UPLOAD_URL_LIFETIME_MS / 1000,
      now,
      pathname,
    });

    return {
      expiresAt: upload.expiresAt,
      headers: upload.headers,
      maxBytes: MAX_UPLOAD_SIZE_BYTES,
      method: upload.method,
      uploadId,
      url: upload.url,
    };
  }

  const validUntil = now + UPLOAD_URL_LIFETIME_MS;
  const token = await issueToken({
    allowedContentTypes: ["application/pdf"],
    maximumSizeInBytes: MAX_UPLOAD_SIZE_BYTES,
    operations: ["put"],
    pathname,
    validUntil,
  });
  const { presignedUrl } = await presign(token, {
    access: "private",
    addRandomSuffix: false,
    allowedContentTypes: ["application/pdf"],
    allowOverwrite: false,
    maximumSizeInBytes: MAX_UPLOAD_SIZE_BYTES,
    operation: "put",
    pathname,
    ttlDays: PENDING_UPLOAD_TTL_DAYS,
    validUntil,
  });

  return {
    expiresAt: new Date(validUntil).toISOString(),
    headers: { "content-type": "application/pdf" },
    maxBytes: MAX_UPLOAD_SIZE_BYTES,
    method: "PUT",
    uploadId,
    url: presignedUrl,
  };
}
