import { type EnvSource } from "../../utils/env.ts";

// Which storage the app uses. Kept free of the drivers themselves so the
// request proxy can ask without loading them.

export type StorageDriver = "blob" | "local" | "s3";

/** True when a Vercel Blob store is connected to the project. */
export function hasBlobCredentials(env: EnvSource = process.env): boolean {
  return Boolean(
    env.BLOB_READ_WRITE_TOKEN?.trim() || env.BLOB_STORE_ID?.trim(),
  );
}

/**
 * - "blob": Vercel Blob. Chosen automatically once a Blob store is connected
 *   to the project, and always on Vercel, where there is no disk to keep
 *   files on.
 * - "local": files on this machine's disk. The default everywhere else.
 * - "s3": an S3-compatible bucket (Cloudflare R2, AWS S3, MinIO). Only when
 *   asked for, with the S3_* variables set.
 *
 * STORAGE_DRIVER overrides the choice.
 */
export function resolveStorageDriver(
  env: EnvSource = process.env,
): StorageDriver {
  const configuredDriver = env.STORAGE_DRIVER?.trim().toLowerCase();

  if (
    configuredDriver === "blob" ||
    configuredDriver === "local" ||
    configuredDriver === "s3"
  ) {
    return configuredDriver;
  }

  if (configuredDriver) {
    throw new Error(
      `Unknown STORAGE_DRIVER "${configuredDriver}". Use "blob", "local" or "s3", or leave it unset.`,
    );
  }

  return hasBlobCredentials(env) || env.VERCEL === "1" ? "blob" : "local";
}

/**
 * True when the browser can send a PDF straight to storage instead of
 * through the app. Vercel caps a request to the app at 4.5 MB, far below the
 * upload limit, so on Vercel Blob or S3 storage this is the only way a larger
 * PDF gets in.
 */
export function supportsDirectUploads(env: EnvSource = process.env): boolean {
  const driver = resolveStorageDriver(env);

  return driver === "blob" || driver === "s3";
}

/**
 * Where the browser sends a direct upload on S3 storage, for the page's
 * content security policy: the bucket's path on the endpoint, or null when
 * the S3 settings are missing. The trailing slash limits the allowance to
 * that path and below. Reads the settings itself so the request proxy can
 * ask without loading the S3 client.
 */
export function s3UploadSource(env: EnvSource = process.env): string | null {
  const endpoint = env.S3_ENDPOINT?.trim().replace(/\/+$/, "");
  const bucket = env.S3_BUCKET?.trim();

  if (!endpoint || !bucket) {
    return null;
  }

  return `${endpoint}/${bucket}/`;
}
