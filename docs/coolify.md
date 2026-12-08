# Running on Coolify

[Coolify](https://coolify.io) runs SignuDoc as an ordinary Node.js app next to a Postgres database. What Vercel does for you by itself (the database migrations, the scheduled jobs, the environment) is set up by hand once, as below. The same steps work on any host that can build a Node.js app and run commands on a schedule.

## 1. The database

Add a PostgreSQL resource in the same Coolify project, and copy its internal connection URL. That URL is `DATABASE_URL` below.

## 2. The app

Add the repository as an application, built with Nixpacks (no Dockerfile is needed):

| Setting                | Value                |
| ---------------------- | -------------------- |
| Build command          | `npm run build`      |
| Start command          | `npm run start`      |
| Pre-deployment command | `npm run db:migrate` |
| Port                   | `3000`               |
| Health check path      | `/login`             |

`npm run db:migrate` runs before every deploy and applies only the migrations the database does not have yet, so a deploy never starts on a database older than its code. Node.js 24 is picked from `package.json`.

Give the app its domain under Domains, with HTTPS. That address, with `https://`, is `APP_URL`.

## 3. Environment variables

Set these under Environment Variables, then deploy.

| Variable                                                                                              | Value                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                                                        | The Postgres URL from step 1.                                                                                                                                                                                   |
| `APP_URL`                                                                                             | The app's public address, such as `https://sign.example.com`.                                                                                                                                                   |
| `BETTER_AUTH_SECRET`                                                                                  | `openssl rand -hex 32`.                                                                                                                                                                                         |
| `CRON_SECRET`                                                                                         | `openssl rand -hex 32`. The scheduled tasks below send it.                                                                                                                                                      |
| `STRICT_SECRETS`                                                                                      | `1`, so the site refuses to start without the secrets above. See [Strict mode](self-hosting.md#strict-mode).                                                                                                    |
| `CLIENT_IP_HEADER`                                                                                    | `x-forwarded-for`, with `TRUSTED_PROXIES` set to the address of Coolify's proxy. See [The visitor's address away from Vercel](self-hosting.md#the-visitors-address-away-from-vercel).                           |
| `SETUP_TOKEN`                                                                                         | Optional. A secret the setup page asks for, so only you can set up the new install.                                                                                                                             |
| `STORAGE_DRIVER`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION` | `s3` and a private bucket, such as Cloudflare R2. Give the bucket the CORS and lifecycle rules in `.env.example`. Without them, files go on the container's disk: mount a persistent volume at `.data/storage`. |
| `BACKUP_S3_BUCKET`, `BACKUP_KEEP_DAYS`                                                                | A second private bucket for the daily backup, and how many days of copies to keep. See [Backups](backup-and-restore.md).                                                                                        |
| `EMAIL_DRIVER`, `MAILGUN_API_KEY`, `MAILGUN_DOMAIN`, `MAILGUN_REGION`                                 | `mailgun` and your Mailgun sending domain. Or leave `EMAIL_DRIVER` unset and set `RESEND_API_KEY` for Resend. Never `capture`, which drops every email.                                                         |
| `RESEND_FROM_EMAIL`, `SUPPORT_EMAIL`                                                                  | Optional. Fix the sender and support addresses here instead of in Settings. The sender must be on the sending domain.                                                                                           |
| `OPERATOR_API_SECRET`                                                                                 | Optional. Lets one outside system make accounts. See [Operator provisioning](self-hosting.md#operator-provisioning).                                                                                            |

Everything else in `.env.example` is optional and works the same here.

## 4. Scheduled tasks

Vercel calls three jobs on a schedule (see `vercel.json`). On Coolify, add one Scheduled Task for each, on the app, with these commands. Each calls the site's own address with `CRON_SECRET`; `-f` makes a failed call show as failed in Coolify's log.

| Name      | Schedule      | Command                                                                                             |
| --------- | ------------- | --------------------------------------------------------------------------------------------------- |
| backup    | `0 8 * * *`   | `curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://sign.example.com/api/internal/backup`    |
| retention | `0 9 * * *`   | `curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://sign.example.com/api/internal/retention` |
| webhooks  | `*/5 * * * *` | `curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://sign.example.com/api/internal/webhooks`  |

Use your own address in place of `sign.example.com`. The schedules are in UTC.

- **retention** is the daily cleanup: stale drafts, scheduled deletions, deadlines and reminders. See [Daily cleanup](self-hosting.md#daily-cleanup).
- **backup** copies the database and files to the backup bucket. It does nothing until one is set.
- **webhooks** sends webhook deliveries that are due for another try. Most deliveries go out at once; this only catches the retries.

If the app's image has no `curl`, use Node.js, which it always has:

```bash
node -e 'fetch(process.argv[1],{headers:{authorization:`Bearer ${process.env.CRON_SECRET}`}}).then(r=>{if(!r.ok)process.exit(1)})' https://sign.example.com/api/internal/webhooks
```

To check one by hand, run its command from the app's terminal in Coolify. With the right secret each answers 200 with a short summary; without it, 401.

## 5. After the first deploy

Open the site and set it up at `/setup`, as on any install. Then, under Settings, Organization, send a test email and check that the scheduled tasks have run once in Coolify's log.
