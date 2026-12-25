# LOADERS bug-report relay

A Cloudflare Worker that turns a bug report from the LOADERS desktop app into a
GitHub issue. Anyone can report a crash without a GitHub account, and no token
ever ships inside the app.

- Endpoint: `https://loaders-bug-report.ziadyahyazakaria.workers.dev`
- Files issues in: `ziaddotdev/loaders-desktop` with the `bug` label
- The GitHub token lives only in the Worker secret `GITHUB_TOKEN`

## Client contract

This is the whole surface the app needs.

```
POST https://loaders-bug-report.ziadyahyazakaria.workers.dev/report
Content-Type: application/json
```

Request body:

```json
{
  "app_version": "0.7.4",
  "os": "Windows 11 23H2 (22631.4460)",
  "timestamp": "2026-12-25T12:31:05Z",
  "operation": "update.install",
  "error_message": "The installer exited with code 1603.",
  "stack": "java.io.IOException: ...\n\tat app.loaders.updates.Updates.install",
  "log": "12:31:04 INFO  update: downloading v0.7.4\n12:31:05 ERROR update: exit 1603",
  "report_id": "9f1c2a7e-6b40-4d2f-9a55-0f1f2b7c9d11"
}
```

| Field | Required | Limit | Notes |
| --- | --- | --- | --- |
| `app_version` | yes | 64 chars | e.g. `0.7.4` |
| `os` | yes | 160 chars | Windows build string |
| `timestamp` | no | 40 chars | ISO 8601 UTC; the relay fills in the server time if missing or unparseable |
| `operation` | no | 120 chars | what was running, e.g. `update.install`; defaults to `unknown` |
| `error_message` | yes | 2000 chars | the message shown in the app |
| `stack` | no | 8000 chars | stack trace |
| `log` | no | 12000 chars | trimmed log slice |
| `report_id` | no | 64 chars | a UUID the app generates per report; a repeat within 15 minutes is ignored |

The whole body must be under **24 KB** (`24 * 1024` bytes). Trim the log slice
before sending: the last 100–200 lines is plenty.

Success:

```json
{ "ok": true, "issue": 12, "url": "https://github.com/ziaddotdev/loaders-desktop/issues/12" }
```

A duplicate report (same `report_id` seen in the last 15 minutes) answers
`200` with `{"ok": true, "deduped": true}` and files nothing.

Errors always come back as JSON with `ok: false` and an `error` code:

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `invalid_json`, `missing_fields` | the body was not JSON, or a required field is empty |
| 404 | `not_found` | wrong path |
| 405 | `method_not_allowed` | not a POST |
| 413 | `payload_too_large` | body over 24 KB |
| 429 | `rate_limited` | more than 5 reports from this IP in 10 minutes |
| 500 | `not_configured` | the Worker has no `GITHUB_TOKEN` secret |
| 502 | `upstream_error`, `github_rejected` | GitHub was unreachable or refused the issue |

What the app should do:

- Send with a **10 second timeout**.
- Treat any 2xx as success and tell the user their report was sent.
- On any other status, or a timeout, tell the user the report could not be sent
  and offer the prefilled GitHub issue form as the fallback. Never block the UI
  or retry in a loop: one automatic retry after 30 seconds is the most that is
  useful, and only for a network error or a 502.
- Do not retry a 429. The message is already in the response.
- `GET /health` answers `{"ok": true}`; the app does not need to call it.

The relay records a 12-character hash of the reporter's IP (never the IP itself)
and puts it in the issue body, so repeated reports from one machine can be
recognised. Nothing else about the machine is sent beyond the fields above.

## How it works

`worker.js` is the whole service:

1. Checks the method, the path and the body size.
2. Rate limits per IP: 5 reports per 10 minutes, counted in the Cloudflare cache
   (no extra storage, no KV namespace).
3. Validates and trims each field, drops control characters, and caps lengths.
4. Ignores a repeated `report_id` within 15 minutes.
5. Creates the issue through the GitHub REST API with the `bug` label, then
   returns the issue number and URL.

The issue title is `[auto] <app version> — <first 80 characters of the error>`.
The body has a small table of the fields, then fenced blocks for the error, the
stack and the log slice. Fences are sized to the content so a log line can never
close them, and `@handles` in user text are broken so a report cannot ping
people.

## Deploy

Needs Node 18+ and a Cloudflare account with Workers (free plan is enough).

```bash
npm install
npx wrangler login          # or set CLOUDFLARE_API_TOKEN
npx wrangler deploy
```

With an API token instead of a browser login:

```bash
export CLOUDFLARE_API_TOKEN=...        # Workers Scripts: Edit, this account only
export CLOUDFLARE_ACCOUNT_ID=0c95114b65dfc91116932b60ac8d697c
npx wrangler deploy
```

`wrangler deploy` prints the URL. With `name = "loaders-bug-report"` and the
account subdomain `ziadyahyazakaria.workers.dev`, that URL is
`https://loaders-bug-report.ziadyahyazakaria.workers.dev`.

## The GitHub token

The Worker needs a token that can write issues on `ziaddotdev/loaders-desktop`
and nothing else. Use a **fine-grained** personal access token:

- Repository access: only `ziaddotdev/loaders-desktop`
- Permissions: **Issues: Read and write** (Metadata: Read is added automatically)
- Expiration: one year, then rotate

Store it as a Worker secret, never in this repo and never in the app:

```bash
npx wrangler secret put GITHUB_TOKEN
# paste the token at the prompt
```

Locally, `.dev.vars` (git-ignored) can hold `GITHUB_TOKEN=...` for `wrangler dev`.

### Rotating the token

1. Create a new fine-grained token with the same scope.
2. `npx wrangler secret put GITHUB_TOKEN` and paste the new value. The new
   secret takes effect on the next request, no redeploy needed.
3. Delete the old token in GitHub → Settings → Developer settings → Fine-grained
   tokens.

If the token is ever exposed, delete it in GitHub first: the relay will start
answering `502 github_rejected` and filing nothing until a new secret is set.

## Limits it stays inside

Cloudflare Workers free plan: 100,000 requests/day, 10 ms CPU per request. A
report costs one subrequest (the GitHub call). The 24 KB cap, the field limits
and the per-IP rate limit keep a loop from turning into a flood of issues.

## Local test

```bash
npx wrangler dev --var GITHUB_TOKEN:... # or put it in .dev.vars
curl -s localhost:8787/health
curl -s -X POST localhost:8787/report \
  -H 'content-type: application/json' \
  -d '{"app_version":"0.7.4","os":"Windows 11","operation":"update.install","error_message":"test"}'
```

## Optional: a custom domain

`bugreport.ziad.devs.li` (or any hostname on a zone in this account) can be
added under the Worker → Settings → Domains & Routes → Add custom domain. The
`workers.dev` URL keeps working either way.
