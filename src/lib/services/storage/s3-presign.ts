import { PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { type EnvSource } from "../../utils/env.ts";
import { createS3Client, readS3Config } from "./s3.ts";

// Direct uploads on S3-compatible storage: a presigned URL good for one PUT
// of one PDF to one key, for a few minutes. The same job a Blob signed URL
// does on Vercel Blob.
//
// A presigned PUT cannot cap the size of what is sent. Nothing about the
// upload is trusted anyway: the app reads it back with a hard size cap and
// validates it (pending-uploads.ts), and deletes it once dealt with. Uploads
// that are never picked up are removed by a lifecycle rule on the bucket's
// pending-uploads prefix (see .env.example).

/** The longest a URL may stay valid. Matches the Blob upload lifetime. */
export const MAX_S3_UPLOAD_LIFETIME_SECONDS = 10 * 60;
const PDF_CONTENT_TYPE = "application/pdf";

export type S3PresignedUpload = {
  expiresAt: string;
  headers: { "content-type": typeof PDF_CONTENT_TYPE };
  method: "PUT";
  url: string;
};

export async function createS3PresignedUpload({
  client,
  env = process.env,
  expiresInSeconds,
  now = Date.now(),
  pathname,
}: {
  client?: S3Client;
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

  const config = readS3Config(env);
  const url = await getSignedUrl(
    client ?? createS3Client(config),
    new PutObjectCommand({
      Bucket: config.bucket,
      ContentType: PDF_CONTENT_TYPE,
      Key: pathname,
    }),
    {
      expiresIn: expiresInSeconds,
      signingDate: new Date(now),
      // The browser must send exactly this content type, or the store
      // refuses the upload.
      signableHeaders: new Set(["content-type"]),
    },
  );

  return {
    expiresAt: new Date(now + expiresInSeconds * 1000).toISOString(),
    headers: { "content-type": PDF_CONTENT_TYPE },
    method: "PUT",
    url,
  };
}
