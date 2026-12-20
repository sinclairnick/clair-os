# Migrating from Postgres/Docker to Cloudflare

A one-time runbook for moving live ClairOS data onto D1 and R2.

> **The data is irreplaceable.** The recipes and images are years of hand-typed
> work. Every step here is additive and reversible: nothing in Postgres or MinIO
> is ever written to, moved, or deleted, and the old stack keeps running until
> the new one is proven. Do not skip the verification step, and do not move DNS
> before it passes.

## 0. Backups first

Take these before touching anything, store them off the server, and **verify
them by restoring**, not just by checking the file exists.

```bash
pg_dump -Fc -U clairos clairos > clairos-$(date +%F).dump
```

```bash
mc mirror --preserve minio/clairos ./minio-backup-$(date +%F)/
```

Confirm `pg_restore --list clairos-*.dump` reads cleanly and that the MinIO copy
matches the source in object count and total bytes. Tag the pre-migration commit
so the whole working stack stays recoverable:

```bash
git tag pre-cf-migration && git push --tags
```

## 1. Rehearse against a scratch database

Never rehearse against production. Restore the dump into a scratch Postgres,
then run the full migration into a **staging** D1 and browse real recipes in the
real UI before going near the live data.

```bash
TZ=UTC DATABASE_URL=postgres://localhost/clairos_scratch pnpm migrate:export
```

`TZ=UTC` is mandatory and enforced by the script. Postgres `timestamp without
time zone` values are parsed in the client's timezone, so running in NZ time
would shift every date in the app by 12–13 hours — silently.

## 2. Export

```bash
TZ=UTC DATABASE_URL=postgres://clairos:...@host/clairos pnpm migrate:export
```

Reads production **read-only** (SELECT statements only) and writes
`migration-out/data.sql` plus `migration-out/row-counts.json`. Statements are
`INSERT OR REPLACE`, so the export can be re-applied safely after a partial
failure.

The script also warns about any family with no admin — those would end up with
nobody able to manage them once authorisation reads roles from `family_members`.

## 3. Import

```bash
pnpm exec wrangler d1 migrations apply clairos --remote
```

```bash
pnpm exec wrangler d1 execute clairos --remote --file=./migration-out/data.sql
```

Use `wrangler d1 import` instead if the file is large.

Because `accounts` and `sessions` come across too, **existing passwords, Google
links and logged-in sessions all keep working** — better-auth's scrypt hashes
are storage-format-identical. Nobody has to reset a password.

## 4. Copy the images

Objects go to the root of the R2 bucket under their existing names, because
`static.home.sinclairs.app` is attached to the bucket as a custom domain and the
URL path *is* the object key.

> **Copy from the live MinIO, not from the backup tarball.** MinIO stores small
> objects *inline* inside `xl.meta` rather than as `part.N` files — 79 of the 670
> objects, including 32 that recipes reference. Extracting part files from the
> tarball therefore looks like it works while silently dropping those images.

The old bucket policy allows anonymous `ListBucket` and `GetObject`, so the
source needs no credentials — it can be expressed inline as an rclone connection
string, with the endpoint quoted because it contains colons:

```
':s3,provider=Minio,endpoint="https://home.sinclairs.app/static":clairos'
```

Only R2 needs credentials. Create them at **R2 → Manage API tokens** (Object Read
& Write), then add the remote with `rclone config` — that keeps the secret in
`~/.config/rclone/rclone.conf` (0600) rather than in shell history:

```
name: r2   type: s3   provider: Cloudflare   region: auto
endpoint: https://<ACCOUNT_ID>.r2.cloudflarestorage.com
```

Two rclone traps, both of which look like a broken token:

- **`endpoint` is an "advanced" option** in the `rclone config` wizard, skipped
  unless you opt in. Without it rclone talks to real AWS and returns 403 or an
  XML parse error. Setting the remote non-interactively avoids the whole issue.
- **A bucket-scoped R2 token cannot call `ListBuckets`.** So `rclone lsd r2:`
  returns `AccessDenied` even when everything is correct, and rclone's default
  bucket-existence precheck fails the same way — hence `no_check_bucket`. Verify
  with a listing *inside* the bucket instead.

```bash
rclone config create r2 s3 provider=Cloudflare region=auto no_check_bucket=true endpoint=https://<ACCOUNT_ID>.r2.cloudflarestorage.com access_key_id=<32-char-key> secret_access_key=<64-char-secret>
```

Sanity-check both ends before copying — the source should report 670 objects,
and the destination should list without error (empty is fine):

```bash
rclone ls ':s3,provider=Minio,endpoint="https://home.sinclairs.app/static":clairos' | wc -l
```

```bash
rclone ls r2:clairos
```

```bash
rclone copy ':s3,provider=Minio,endpoint="https://home.sinclairs.app/static":clairos' r2:clairos --transfers 8 --progress
```

Use `copy`, never `sync` — `sync` can delete on the destination, and no step of
this migration ever needs to delete anything. Then confirm every object arrived
with a matching size and MD5:

```bash
rclone check ':s3,provider=Minio,endpoint="https://home.sinclairs.app/static":clairos' r2:clairos --one-way
```

### Why the URLs get rewritten

The old URLs were **not** what `.env.production.example` suggested. nginx served
`/static/` by stripping the prefix and proxying to MinIO, where `clairos` was the
bucket, so every stored URL looks like:

```
https://home.sinclairs.app/static/clairos/<object>
```

That host now belongs to the Worker, which does not serve objects — so those URLs
would break. Step 2's export therefore rewrites all of them to:

```
https://static.home.sinclairs.app/<object>
```

Until `static.home.sinclairs.app` is attached to the bucket as an R2 custom
domain, those rewritten URLs will 404 — they point at a host that does not
resolve yet. That is expected, not a failed migration, so if the DNS work is
deferred, leave the image checks in step 5 until last. The database verification
does not depend on it.

It reports the rewrite count and prints any URL that did not match the expected
prefix instead of silently migrating something that would 404. `users.image`
holds Google avatar URLs on an external host and is deliberately left untouched.

## 5. Verify — before any DNS change

```bash
TZ=UTC DATABASE_URL=postgres://clairos:...@host/clairos pnpm migrate:verify
```

This compares the two databases directly and exits non-zero on any difference:

- **Row counts** for all 21 tables — catches dropped rows, and nothing else.
- **Full value-by-value diff** of every hand-authored table (recipes, ingredients,
  ingredient groups, shopping lists and items, tasks, bills, reminders, meals,
  calendar events, families, members). This is the check that actually catches
  escaping corruption, truncation, encoding damage, timezone shifts and JSON
  double-encoding.

Then check the images resolve. Every distinct URL, not a spot check:

```bash
pnpm exec wrangler d1 execute clairos --remote --json \
  --command "SELECT DISTINCT image_url FROM recipes WHERE image_url IS NOT NULL" \
  | python3 -c "import sys,json,urllib.request as u; raw=sys.stdin.read(); \
[print(r['image_url'], u.urlopen(r['image_url']).status) for r in json.loads(raw[raw.index('['):])[0]['results']]"
```

Finally, spot-check a reminder's `remind_at` renders as the same wall-clock time
in the new UI as in the old one.

## 6. Cut over

1. Repoint `static.home.sinclairs.app` → R2 custom domain.
2. Repoint `home.sinclairs.app` → the Worker.
3. Log in with an existing account (should *not* require a password reset), load
   the dashboard, open several old recipes, confirm images render.

## 7. Keep the old stack for a fortnight

**Leave the Compose stack running and untouched.** Postgres and MinIO keep their
data; nothing is torn down. Rollback during this window is a DNS change and
nothing else.

Only after the window closes:

```bash
pg_dump -Fc -U clairos clairos > clairos-final.dump
```

```bash
pnpm exec wrangler d1 export clairos --remote --output=clairos-d1-final.sql
```

Archive both, then decommission the server.

## What changed in behaviour

- **Reminder notifications no longer send.** Sidequest and `web-push` are gone;
  reminders remain fully usable in the UI (create, assign, dismiss) but nothing
  pushes. A Worker cron trigger can restore this later — push *subscriptions*
  are still collected in the meantime.

  > **Keep the old `VAPID_PRIVATE_KEY`**, even though nothing deploys it today.
  > A push subscription is permanently bound to the keypair that created it, so
  > delivery to any existing subscription requires the private key matching the
  > public key it was created with. Two consequences: `VAPID_PUBLIC_KEY` must be
  > set to the *same* value the Postgres deployment used, and the private key
  > must be archived somewhere safe (a password manager, not this repo) against
  > the day sending returns. Losing it orphans every stored subscription and
  > forces every user to revoke and re-grant notification permission.
  > `VAPID_SUBJECT` is only a `mailto:` contact string and can be recreated.
- **Role changes and member removals now take effect immediately.** The old
  OpenFGA path only ever granted relations and never revoked them, so demoted
  and removed users kept their access. Roles are now read live from
  `family_members`.
- **Several endpoints that were unauthenticated or unchecked are now enforced** —
  see the security note in the migration PR.
