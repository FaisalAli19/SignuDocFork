import { Readable } from "node:stream";

import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";

import { type BackupStore } from "./backup.ts";
import {
  createS3Client,
  readS3Config,
  type S3Like,
} from "./services/storage/s3.ts";
import { type EnvSource } from "./utils/env.ts";

// A bucket on S3-compatible storage (Cloudflare R2, AWS S3, MinIO) as a
// backup store: the backup's own bucket, or the app's when it keeps its
// files on S3. It uses the app's S3 credentials (S3_ENDPOINT,
// S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY). Keep the bucket private.

/** DeleteObjects takes at most this many keys at a time. */
const DELETE_BATCH_SIZE = 1000;

type UploadStream = (input: {
  body: ReadableStream<Uint8Array> | Readable;
  bucket: string;
  contentType: string;
  key: string;
}) => Promise<void>;

type ListResult = {
  Contents?: Array<{ Key?: string; LastModified?: Date; Size?: number }>;
  IsTruncated?: boolean;
  NextContinuationToken?: string;
};

type GetResult = {
  Body?: { transformToWebStream(): ReadableStream<Uint8Array> };
  ContentType?: string;
};

type DeleteResult = {
  Errors?: Array<{ Code?: string; Key?: string; Message?: string }>;
};

function isNotFound(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)
    ?.$metadata?.httpStatusCode;

  return name === "NoSuchKey" || name === "NotFound" || status === 404;
}

/**
 * A stream of unknown length (the database export) goes up in parts, so it
 * is never held whole in memory.
 */
function multipartUpload(client: S3Client): UploadStream {
  return async ({ body, bucket, contentType, key }) => {
    await new Upload({
      client,
      params: {
        Body: body instanceof Readable ? body : Readable.fromWeb(body as never),
        Bucket: bucket,
        ContentType: contentType,
        Key: key,
      },
    }).done();
  };
}

export function createS3BackupStore(
  bucket: string,
  env: EnvSource = process.env,
  {
    client,
    uploadStream,
  }: {
    /** Replaced by a fake in tests. */
    client?: S3Like;
    /** Replaced by a fake in tests, where there is no store to upload to. */
    uploadStream?: UploadStream;
  } = {},
): BackupStore {
  const realClient = client ? null : createS3Client(readS3Config(env));
  const s3: S3Like = client ?? realClient!;
  const putStream =
    uploadStream ??
    (realClient
      ? multipartUpload(realClient)
      : async () => {
          throw new Error("No multipart upload in this store.");
        });

  return {
    async delete(pathnames) {
      for (
        let start = 0;
        start < pathnames.length;
        start += DELETE_BATCH_SIZE
      ) {
        const batch = pathnames.slice(start, start + DELETE_BATCH_SIZE);
        const result = (await s3.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: {
              Objects: batch.map((Key) => ({ Key })),
              Quiet: true,
            },
          }),
        )) as DeleteResult;

        if (result.Errors && result.Errors.length > 0) {
          const keys = result.Errors.map((error) => error.Key).join(", ");

          throw new Error(`Could not delete from the backup store: ${keys}`);
        }
      }
    },
    async get(pathname) {
      try {
        const result = (await s3.send(
          new GetObjectCommand({ Bucket: bucket, Key: pathname }),
        )) as GetResult;

        if (!result.Body) {
          return null;
        }

        return {
          contentType: result.ContentType ?? "application/octet-stream",
          stream: result.Body.transformToWebStream(),
        };
      } catch (error) {
        if (isNotFound(error)) {
          return null;
        }

        throw error;
      }
    },
    async list({ cursor, prefix }) {
      const result = (await s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          ContinuationToken: cursor,
          MaxKeys: 1000,
          Prefix: prefix,
        }),
      )) as ListResult;

      return {
        blobs: (result.Contents ?? []).flatMap((object) =>
          object.Key
            ? [
                {
                  pathname: object.Key,
                  size: object.Size ?? 0,
                  uploadedAt: object.LastModified ?? new Date(0),
                },
              ]
            : [],
        ),
        cursor: result.NextContinuationToken,
        hasMore: result.IsTruncated === true,
      };
    },
    async put(pathname, body, { contentType }) {
      if (typeof body === "string" || Buffer.isBuffer(body)) {
        await s3.send(
          new PutObjectCommand({
            Body: body,
            Bucket: bucket,
            ContentType: contentType,
            Key: pathname,
          }),
        );

        return;
      }

      await putStream({ body, bucket, contentType, key: pathname });
    },
  };
}
