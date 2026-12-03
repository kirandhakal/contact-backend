# Universal Contact Form Backend

Reusable backend for contact forms on frontend-only websites. It supports multi-tenant forms, exact origin allowlists, JSON Schema validation, idempotent submissions, spam honeypots, PostgreSQL outbox delivery, email, signed webhooks, retries, and retention cleanup.

## Quick Start

The Next.js frontend lives in `../react`; see its [setup guide](../react/CONTACT_SETUP.md). This service is API-only. New tenant, pagination, and analytics endpoints are documented in [MANAGEMENT_API.md](./MANAGEMENT_API.md).

```bash
cp .env.example .env
docker compose up -d postgres
npm install
npm run migrate
npm run migrate:status
npm run dev
```

Run the worker in a second terminal:

```bash
npm run worker
```

## Verification

```bash
npm test
npm run typecheck
npm run build
npm audit --omit=dev
```

See [UNIVERSAL_CONTACT_FORM_BACKEND.md](./UNIVERSAL_CONTACT_FORM_BACKEND.md) for the full API contract and operational notes.

### Migration history

Applied migrations are recorded in the `schema_migrations` table with their
checksum, timestamp, and duration. The runner skips files that already ran and
refuses to continue if an applied file was edited afterwards. Show the status
table with:

```bash
npm run migrate:status
```

`pending` means the file has not run yet; `changed` means its checksum no longer
matches the recorded run and needs a new migration instead.

### Deployment smoke test

The deployment workflow runs `node scripts/smoke-signup.mjs` inside the app
container after readiness succeeds. It posts an empty signup payload, requires a
`422 Invalid request` response, and checks the database for newly created tenant,
admin, pending-signup, challenge, or auth-rate-limit records. Run it manually with:

```sh
docker compose --env-file .env.docker exec -T app node scripts/smoke-signup.mjs
```

### Worker leases, shutdown, and delivery semantics

Workers claim jobs with PostgreSQL `FOR UPDATE SKIP LOCKED` and store a unique
worker identity, lease token, and lease expiry. While a delivery is running the
lease is renewed; if a worker crashes, another worker can reclaim the job only
after the lease expires. Delivered/failed acknowledgements verify the lease token,
so a worker that lost ownership cannot overwrite the newer owner's result. Rows
left `processing` by older versions are recovered after the lease window rather
than being reset on startup.

`SIGINT` and `SIGTERM` stop new ticks, wait up to `WORKER_SHUTDOWN_TIMEOUT_MS`
for the active tick, close the pool, and then exit. If the timeout is reached,
the in-flight lease is left to expire so another worker can recover the job.
The first signal wins; a second signal does not run shutdown twice. The Docker
command remains `node dist/worker.js`.

Upload expiry moves pending files to `deleted` and atomically records their
object keys in `upload_deletion_jobs`. If an uploaded object cannot be recorded
in the database, the API also queues its key for deletion. Deletion successes
are recorded, failures use the same exponential backoff pattern, and retries
continue on later ticks. Deletion is idempotent (a missing object counts as
success).

Delivery is **at-least-once**, not exactly-once. A crash after a provider accepts
a message but before the acknowledgement is stored can cause a retry. Webhook
payloads keep the stable `deliveryId`, custom webhooks also receive an
`Idempotency-Key`, Twilio requests use `I-Twilio-Idempotency-Token`, and email
uses a stable `Message-ID`. SMTP, Slack, and Discord incoming webhooks do not
guarantee provider-side deduplication, so consumers should handle duplicates.

The daily worker cleanup deletes expired pending signups and auth rate limits
immediately. Authentication challenges are retained for one day after expiry or
consumption so recently issued reset tokens remain valid; older challenges and
their expired tokens are removed.

### Seed an admin on the deployed server

Set `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` (8–256 characters) in
`/var/www/contact-backend/.env.docker`, then run from that directory:

```sh
docker compose --env-file .env.docker run --rm app node dist/config/migrate.js
docker compose --env-file .env.docker run --rm app node dist/config/seed-admin.js
```

No host `package.json` or Node installation is required. Existing admins are
left unchanged. For GitHub Actions, manually run **CI/CD** with **seed_admin**
checked. This runs the seed after migrations using the server environment;
ordinary pushes do not seed accounts. Remove seed credentials after initial setup.

### Login cooldowns

All account roles and both login portals share a normalized-email cooldown.
Every five failed logins locks sign-in for 1, 5, 25, 125, then 625 minutes,
then 24 hours (the maximum). Attempts during a lock do not extend it;
a successful login after expiry resets escalation. Unknown accounts receive
identical responses. PostgreSQL persists and serializes these counters across
application instances. Apply migrations before starting the updated app.
HTTP 429 includes `Retry-After`, `retryAfterSeconds`, and `lockedUntil`;
the frontend displays a countdown and disables submission until it expires.

### Email-verified signup and password reset

Tenant signup now creates a pending account and sends a six-digit code. When
`TURNSTILE_SECRET_KEY` is configured, `POST /v1/auth/signup` also requires a
valid `Turnstile-Token` header to prevent automated workspace creation. The
account and workspace are only created after `POST /v1/auth/signup/verify`
accepts the correct code. Successful verification redirects the web app to
`/login?signup=complete`; it does not attempt an automatic login.

Tenant password reset uses `POST /v1/auth/forgot-password`, the matching
`/verify` and `/resend` endpoints, then `POST /v1/auth/reset-password`. Reset
tokens are single-use, short-lived, and revoked along with existing sessions.
Unknown or ineligible emails receive the same response and no code.

Codes are stored as keyed HMAC hashes, never plaintext. Defaults are a 5-minute
expiry, 60-second resend cooldown, five attempts, and a 15-minute lock. Auth
rate limits are persisted in PostgreSQL. Configure delivery with `SMTP_URL` or
the `MAIL_*` variables. Set `OTP_HMAC_KEY` to a dedicated secret, or it falls
back to `DATA_ENCRYPTION_KEY`. Set `TRUST_PROXY` only when a trusted reverse
proxy supplies client IP headers. Locked challenges remain locked for 15 minutes.

New workspace/tenant names are normalized with `slugify` (for example,
`Acme Studio` becomes `acme-studio`). Names that produce an empty slug are rejected.
Existing tenant names are preserved.

The API now applies migrations before listening, including the login-lockout table.
Migrations run in one transaction under a PostgreSQL advisory lock so simultaneous
API starts cannot apply them concurrently. A migration failure is logged and stops
startup instead of allowing signup while login tables are missing. The database
user therefore needs the same schema permissions as the migration command.

### Delivery integrations and confirmations

The form editor supports multiple email, Twilio SMS, Slack, Discord, and signed
webhook rules, including updates to existing forms. See the web app's
`/docs/integrations` for setup, message placeholders, examples, and signature
verification.

- `email`: `config.to` or `config.recipientField`; optional `subject` and `template`.
  Custom SMTP adds `smtpHost`, `smtpPort` (465 or 587), `smtpUser`, `from`, and
  `secret` (password). Otherwise the worker uses `SMTP_URL` and `EMAIL_FROM`.
- `sms`: `config.accountSid`, `from`, `to` or `recipientField`, `template`, and
  `secret` (Twilio Auth Token). Numbers use E.164 international format.
- `slack`: `config.template` and `secret` (the incoming webhook URL from
  `hooks.slack.com`). Messages are sent as plain text with Markdown parsing and
  link previews disabled. Set `ENABLE_SLACK=false` to disable this channel.
- `discord`: `config.template` and `secret` (the channel webhook URL).
- `webhook`: `config.url`, optional `template`, and a signing `secret` of at least
  24 characters. The event retains `data` and includes rendered `message` when set.
  Slack and Discord incoming webhook URLs are translated into their native message
  formats automatically.

Templates support `{{fieldKey}}`, `{{form.name}}`, `{{submission.id}}`, and
`{{submission.createdAt}}`. Recipient fields must exist and be required strings.
Templates are plain text, not HTML or executable expressions. Invalid recipients
fail delivery. SMS, Discord, and Slack outputs are truncated at 1,600, 2,000, and
4,000 characters.

`GET /v1/admin/forms/:publicKey/destinations` returns authorized configuration with
`hasSecret` flags, never the secret. Update destinations in the normal form PATCH
request. Include each existing destination `id` and omit `secret` to keep its
credential, or provide a new secret to rotate it. The array replaces the active
rules; an empty array disables all rules for future submissions. Queued jobs keep
their original settings. Public form endpoints never return integrations.

Newly saved destination configuration and secrets are encrypted together with
AES-256-GCM using `DATA_ENCRYPTION_KEY`; app and worker must share this key.
Legacy plaintext destinations remain readable and are encrypted when resaved.
Back up the key and do not rotate it without migrating encrypted records.
Provider response bodies and SMTP errors are not retained because they can expose
credentials. HTTP connections reject private addresses and redirects and pin DNS
resolution; custom SMTP requires TLS and a public host.

SMTP uses a separate `SMTP_TIMEOUT_MS` setting (30 seconds by default), rather
than the shorter webhook timeout. Public IPv4 addresses are preferred when a
host also advertises IPv6, to support deployments without outbound IPv6.
Failed jobs retain safe error categories for authentication, connection, TLS,
and sender/recipient rejection without retaining provider responses. Inspect
`outbox_jobs.last_error` when diagnosing missing mail.

Apply migration 007 and deploy both app and worker, plus the frontend. The API's
startup migration runner handles the new channel constraint. Real provider
credentials and a running worker are required for delivery; saving a form does not
send a test message. Delivery is at least once with up to eight attempts, so signed
webhook receivers should deduplicate submission IDs.

### Website contact inbox

The public website uses `POST /v1/site-contact`, independently of tenant forms.
Migration `009_site_contact_messages.sql` creates its dedicated table and is
applied on backend startup. Deploy this backend together with the frontend.
`GET /v1/admin/site-contact?page=1&limit=20` and
`DELETE /v1/admin/site-contact/:id` require a super or sudo account; tenant
accounts are denied. The frontend exposes this inbox as **Form submissions**.
Messages remain until deleted by a service administrator. No public form key,
email provider, worker, or tenant destination is needed to receive these messages.
When `TURNSTILE_SECRET_KEY` is configured, submissions must also include a valid
`Turnstile-Token` header; the public site key is configured in the frontend as
`NEXT_PUBLIC_TURNSTILE_SITE_KEY`.
