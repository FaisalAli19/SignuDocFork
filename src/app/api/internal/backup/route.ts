import { NextResponse } from "next/server";

import {
  type BackupSettings,
  type BackupStore,
  createVercelBlobStore,
  isBackupStoreTheAppStore,
  readBackupSettings,
  resolveBackupSource,
  runBackup,
} from "@/lib/backup";
import { createS3BackupStore } from "@/lib/backup-s3";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { identifyRetentionCaller } from "@/lib/retention-job";
import { logRouteError, logSecurityEvent } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { readEnv } from "@/lib/utils/env";

// The daily backup to a second Blob store or S3 bucket (src/lib/backup.ts),
// called by Vercel's cron job (vercel.json). It does nothing until
// BACKUP_BLOB_READ_WRITE_TOKEN or BACKUP_S3_BUCKET is set.
//
// Callers are trusted the same way as the daily cleanup's: with CRON_SECRET
// set, only Vercel's own call gets in. Without it, anyone may call, and a
// run happens at most once in 20 hours whoever asks, which is the most an
// outside caller can make it cost.

export const maxDuration = 300;

const ANONYMOUS_RUN_INTERVAL_MS = 20 * 60 * 60 * 1000;
/** Leaves time to write the summary before the function is stopped. */
const COPY_BUDGET_MS = 240_000;

function openSource(source: "blob" | "s3"): BackupStore {
  return source === "s3"
    ? createS3BackupStore(readEnv(process.env, "S3_BUCKET") ?? "")
    : createVercelBlobStore();
}

function openTarget(settings: BackupSettings): BackupStore {
  return settings.store === "s3"
    ? createS3BackupStore(settings.bucket)
    : createVercelBlobStore(settings.token);
}

async function handle(request: Request) {
  const startedAt = Date.now();
  const caller = identifyRetentionCaller(request.headers.get("authorization"));

  if (caller === "denied") {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const settings = readBackupSettings();
  const source = resolveBackupSource();

  if (!settings || !source) {
    return caller === "authorized"
      ? NextResponse.json({ status: "not_configured" })
      : new NextResponse(null, { status: 204 });
  }

  if (isBackupStoreTheAppStore(settings)) {
    logSecurityEvent("error", {
      category: "backup_misconfigured",
      message:
        settings.store === "s3"
          ? "BACKUP_S3_BUCKET is the app's own bucket. Make a second bucket for backups."
          : "BACKUP_BLOB_READ_WRITE_TOKEN is for the app's own Blob store. Make a second store for backups and use its token.",
      path: getRequestPathname(request),
    });

    return NextResponse.json(
      { error: "The backup store is the app's own store." },
      { status: 500 },
    );
  }

  if (caller === "anonymous") {
    const ration = await consumeRateLimit({
      key: "job:backup",
      limit: 1,
      windowMs: ANONYMOUS_RUN_INTERVAL_MS,
    });

    if (!ration.allowed) {
      return new NextResponse(null, { status: 204 });
    }
  }

  try {
    const summary = await runBackup({
      deadline: startedAt + COPY_BUDGET_MS,
      keepDays: settings.keepDays,
      source: openSource(source),
      target: openTarget(settings),
    });
    const failed = summary.fileFailures.length > 0;

    logSecurityEvent(failed ? "error" : "info", {
      category: "backup_finished",
      message: failed
        ? `The backup finished, but ${String(summary.fileFailures.length)} files could not be copied.`
        : "The backup finished.",
      metadata: { ...summary, fileFailures: summary.fileFailures.slice(0, 20) },
    });

    if (caller === "authorized") {
      return NextResponse.json(summary, { status: failed ? 500 : 200 });
    }

    return new NextResponse(null, { status: failed ? 500 : 204 });
  } catch (error) {
    logRouteError(error, {
      category: "backup_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "The backup failed.",
      path: getRequestPathname(request),
    });

    return new NextResponse(null, { status: 500 });
  }
}

export function GET(request: Request) {
  return handle(request);
}

export function POST(request: Request) {
  return handle(request);
}
