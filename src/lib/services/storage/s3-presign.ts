import { PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { MAX_UPLOAD_SIZE_BYTES } from "../../types/domain.ts";
import { type EnvSource } from "../../utils/env.ts";
import { createS3Client, readS3Config } from "./s3.ts";

// Direct uploads on S3-compatible storage: a presigned URL good for one PUT
// of one PDF of one declared size to one key, for a few minutes. The same
// job a Blob signed URL does on Vercel Blob.
//
// The size is part of the signature, so the store refuses a body of any
// other size, and a size over the upload limit is never signed. That keeps
// the bucket from holding more than the limit per URL. Nothing about the
// upload is trusted anyway: the app reads it back with a hard size cap and
// validates it (pending-uploads.ts), and deletes it once dealt with. Uploads
// that are never picked up are removed by a lifecycle rule on the bucket's
// pending-uploads prefix (see .env.example).

/** The longest a URL may stay valid. Matches the Blob upload lifetime. */
export const MAX_S3_UPLOAD_LIFETIME_SECONDS = 10 * 60;
const PDF_CONTENT_TYPE = "application/pdf";

export class UploadSizeError extends Error {
  constructor() {
    super(
      `Give the PDF's size in bytes, from 1 to ${String(MAX_UPLOAD_SIZE_BYTES)}.`,
    );
    this.name = "UploadSizeError";
  }
}

export type S3PresignedUpload = {
  expiresAt: string;
  headers: {
    "content-length": string;
    "content-type": typeof PDF_CONTENT_TYPE;
  };
  method: "PUT";
  url: string;
};

/** True for a whole number of bytes from 1 up to the upload limit. */
export function isAllowedUploadSize(size: unknown): size is number {
  return (
    typeof size === "number" &&
    Number.isInteger(size) &&
    size > 0 &&
    size <= MAX_UPLOAD_SIZE_BYTES
  );
}

export async function createS3PresignedUpload({
  client,
  contentLength,
  env = process.env,
  expiresInSeconds,
  now = Date.now(),
  pathname,
}: {
  client?: S3Client;
  /** The exact size of the PDF that will be sent, in bytes. */
  contentLength: number;
  env?: EnvSource;
  expiresInSeconds: number;
  now?: number;
  pathname: string;
}): Promise<S3PresignedUpload> {
  if (
    !Number.isInteger(expiresInSeconds) ||
    expiresInSeconds <= 0 ||
    expiresInSeconds > MAX_S3_UPLOAD_LIFETIME_SECONDS
  ) {
    throw new Error(
      `An upload URL lifetime must be 1 to ${String(MAX_S3_UPLOAD_LIFETIME_SECONDS)} seconds.`,
    );
  }

  if (!isAllowedUploadSize(contentLength)) {
    throw new UploadSizeError();
  }

  const config = readS3Config(env);
  const url = await getSignedUrl(
    client ?? createS3Client(config),
    new PutObjectCommand({
      Bucket: config.bucket,
      ContentLength: contentLength,
      ContentType: PDF_CONTENT_TYPE,
      Key: pathname,
    }),
    {
      expiresIn: expiresInSeconds,
      signingDate: new Date(now),
      // The upload must carry exactly this content type and size, or the
      // store refuses it.
      signableHeaders: new Set(["content-length", "content-type"]),
    },
  );

  return {
    expiresAt: new Date(now + expiresInSeconds * 1000).toISOString(),
    headers: {
      "content-length": String(contentLength),
      "content-type": PDF_CONTENT_TYPE,
    },
    method: "PUT",
    url,
  };
}
