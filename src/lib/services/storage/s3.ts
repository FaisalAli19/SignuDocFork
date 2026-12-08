import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import { type EnvSource } from "../../utils/env.ts";
import { assertServiceConfig } from "../service-config.ts";
import {
  normalizeStorageKey,
  type StorageObjectHead,
  StorageObjectNotFoundError,
  type StorageService,
} from "./types.ts";

// Any S3-compatible store: Cloudflare R2, AWS S3, MinIO and the like. The
// bucket stays private; every read goes through the app, which checks who is
// asking first.

const REQUIRED_VARIABLES = [
  "S3_ENDPOINT",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
] as const;

export type S3Config = {
  accessKeyId: string;
  bucket: string;
  endpoint: string;
  region: string;
  secretAccessKey: string;
};

/** The part of the S3 client this driver uses. Replaced by a fake in tests. */
export type S3Like = {
  send(command: unknown): Promise<unknown>;
};

type S3Body = {
  transformToByteArray(): Promise<Uint8Array>;
  transformToWebStream(): ReadableStream<Uint8Array>;
};

type GetObjectResult = {
  Body?: S3Body;
  ContentLength?: number;
  ContentType?: string;
  ETag?: string;
};

type HeadObjectResult = {
  ContentLength?: number;
  ContentType?: string;
  ETag?: string;
};

export function readS3Config(env: EnvSource = process.env): S3Config {
  assertServiceConfig("storage", REQUIRED_VARIABLES, env);

  return {
    accessKeyId: env.S3_ACCESS_KEY_ID!.trim(),
    bucket: env.S3_BUCKET!.trim(),
    endpoint: env.S3_ENDPOINT!.trim(),
    region: env.S3_REGION?.trim() || "auto",
    secretAccessKey: env.S3_SECRET_ACCESS_KEY!.trim(),
  };
}

export function createS3Client(config: S3Config): S3Client {
  return new S3Client({
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    endpoint: config.endpoint,
    // R2 and most self-hosted stores expect the bucket in the path, not in a
    // subdomain of the endpoint.
    forcePathStyle: true,
    region: config.region,
    // Newer SDKs add a CRC32 of the request body to every PutObject. On a
    // presigned PUT that is the checksum of an empty body, so the store would
    // refuse the browser's real PDF. Only send checksums an operation needs.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

function httpStatusOf(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } } | null)
    ?.$metadata?.httpStatusCode;
}

function isNotFound(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;

  return (
    name === "NoSuchKey" || name === "NotFound" || httpStatusOf(error) === 404
  );
}

/**
 * The store refused a conditional write. 412 means the object is already
 * there; R2 answers 409 when another write to the same key is in flight.
 */
function isConditionalWriteRefused(error: unknown): boolean {
  const status = httpStatusOf(error);

  return status === 412 || status === 409;
}

type CreateS3StorageServiceOptions = {
  client?: S3Like;
  env?: EnvSource;
};

export function createS3StorageService({
  client,
  env = process.env,
}: CreateS3StorageServiceOptions = {}): StorageService {
  const config = readS3Config(env);
  const s3: S3Like = client ?? createS3Client(config);
  const bucketName = config.bucket;

  async function fetchObject(key: string) {
    const normalizedKey = normalizeStorageKey(key);

    try {
      const result = (await s3.send(
        new GetObjectCommand({ Bucket: bucketName, Key: normalizedKey }),
      )) as GetObjectResult;

      if (!result.Body) {
        throw new StorageObjectNotFoundError(normalizedKey);
      }

      return { body: result.Body, normalizedKey, result };
    } catch (error) {
      if (isNotFound(error)) {
        throw new StorageObjectNotFoundError(normalizedKey);
      }

      throw error;
    }
  }

  async function headObject(key: string): Promise<StorageObjectHead> {
    const normalizedKey = normalizeStorageKey(key);

    try {
      const result = (await s3.send(
        new HeadObjectCommand({ Bucket: bucketName, Key: normalizedKey }),
      )) as HeadObjectResult;

      return {
        bucketName,
        contentLength: result.ContentLength,
        contentType: result.ContentType,
        etag: result.ETag,
        exists: true,
        key: normalizedKey,
      };
    } catch (error) {
      if (isNotFound(error)) {
        return { bucketName, exists: false, key: normalizedKey };
      }

      throw error;
    }
  }

  return {
    async deleteObject(key) {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: bucketName,
          Key: normalizeStorageKey(key),
        }),
      );
    },
    async getObject(key) {
      const { body, normalizedKey, result } = await fetchObject(key);
      const bytes = await body.transformToByteArray();

      return {
        body: bytes,
        bucketName,
        contentLength: bytes.byteLength,
        contentType: result.ContentType,
        etag: result.ETag,
        key: normalizedKey,
      };
    },
    async getObjectStream(key) {
      const { body, normalizedKey, result } = await fetchObject(key);

      return {
        bucketName,
        contentLength: result.ContentLength,
        contentType: result.ContentType,
        key: normalizedKey,
        stream: body.transformToWebStream(),
      };
    },
    headObject,
    async putObject(input) {
      const normalizedKey = normalizeStorageKey(input.key);

      try {
        await s3.send(
          new PutObjectCommand({
            Body: input.body,
            Bucket: bucketName,
            ContentType: input.contentType,
            Key: normalizedKey,
            // Keys are complete and deterministic. Asked to keep what is
            // there, the store itself refuses a second write to the key.
            ...(input.keepExisting ? { IfNoneMatch: "*" } : {}),
          }),
        );
      } catch (error) {
        // A refused conditional write is fine only if an object really is
        // there now; anything else is still a failure.
        if (
          !input.keepExisting ||
          !isConditionalWriteRefused(error) ||
          !(await headObject(normalizedKey)).exists
        ) {
          throw error;
        }
      }

      return { bucketName, key: normalizedKey };
    },
  };
}
