# RepoLedger

GitHub only keeps 14 days of traffic data. RepoLedger keeps it permanently.

- **Look up anyone:** open `/u/<username>` to see a GitHub user's public repositories: stars (with full star history), commits, lines changed, issues, pull requests and contributors. No sign-in needed.
- **Sign in for your traffic:** install the RepoLedger GitHub App on the repositories you choose to keep their views, unique visitors, clones and referring sites, collected every six hours.

Traffic is only ever shown to the signed-in owner. Public lookups never include it.

## Security model

RepoLedger signs people in through a **GitHub App** rather than a plain OAuth app, so access is narrow and visible:

| Permission | Access | Why |
|---|---|---|
| Administration | read | GitHub requires it for the traffic API (views, clones, referrers) |
| Issues | read | Issue counts |
| Pull requests | read | Pull-request counts |
| Metadata | read | Repository names (required for every GitHub App) |
| Contents | **not requested** | RepoLedger can never read code |

- **Users choose repositories:** they pick all repositories or specific ones on GitHub's install screen.
- **No user tokens stored:** the sign-in token is used once to identify the user, then revoked. Collection uses one-hour installation tokens minted from the app's private key.
- **Sessions:** random tokens stored as SHA-256 hashes, in `HttpOnly`, `SameSite=Lax` cookies that are `Secure` over HTTPS.
- **Request protection:**
  - a strict Content-Security-Policy and other security headers
  - per-client rate limits (IPv6 clients are grouped by /56 network, so rotating addresses doesn't help)
  - an Origin check on every state-changing request
  - API responses are marked `no-store`, so no browser or proxy cache keeps private traffic
- **Shared GitHub budget:** public lookups stop when the hourly GitHub budget falls to its reserve, so one large
  account can't use up everyone's lookups. Every GitHub request has a timeout, and tokens are only ever sent to
  `api.github.com`.
- **Bounded storage:** cached lookups expire after 30 days unopened and are capped at 200, so lookups can't fill the
  database and crowd out owners' traffic.
- **Users can leave:**
  - *Delete my data* uninstalls the app and deletes their stats immediately.
  - Uninstalling on GitHub deletes them on the next collection run.
  - Removing a repo from the installation deletes that repo's traffic.

The app's private key, client secret and lookup token are the sensitive values. Keep them only in `.env` locally; on
AWS they live in SSM Parameter Store as encrypted SecureString parameters.

## Stack

Serverless on AWS (one CloudFormation stack, `aws/template.yaml`):

| Part | Technology |
|---|---|
| Frontend | HTML, CSS and vanilla JavaScript (`public/`), charts with Plotly.js (CSP-safe build) |
| Web | Node.js + Express (`server.js`) in a Lambda behind an API Gateway HTTP API (`lambda.js`) |
| Background work | A worker Lambda: username lookups, collections, and two schedules (collect every 6 hours, housekeeping hourly) |
| Database | DynamoDB, one on-demand table (`src/db.js` describes the keys) |
| Secrets | SSM Parameter Store (SecureString) |

```
browser ──HTTPS──> API Gateway (HTTP API) ──> web Lambda (Express) ──> DynamoDB
                                                   │ async invoke          ▲
                                                   ▼                       │
                    EventBridge schedules ──> worker Lambda ──> GitHub API ┘
```

The web function never does slow work itself: a Lambda is frozen once it has answered. It records a job in
DynamoDB and hands it to the worker; the page polls the job's progress. Rate limits are counters in DynamoDB, so
every Lambda instance shares them.

## Running locally

Requires Node.js 20+ and Docker (for DynamoDB Local).

```bash
npm install
docker run -d -p 8010:8000 --name repoledger-dynamodb amazon/dynamodb-local
cp .env.example .env        # DYNAMODB_ENDPOINT=http://localhost:8010 (and optionally GITHUB_PUBLIC_TOKEN)
npm run init-db             # creates the table; safe to re-run
npm start                   # http://localhost:8600
```

Locally there is no worker Lambda: lookups and collections run inside the server process.

Username lookups work straight away. A `GITHUB_PUBLIC_TOKEN` (a GitHub token with no scopes) raises GitHub's limit from 60 to 5,000 requests per hour.

### Enabling sign-in

```bash
npm run create-app
```

This opens GitHub with the app's name, URLs and read-only permissions filled in. Confirm, and the script saves the app's credentials to `.env`. Restart `npm start`.

It uses `PUBLIC_URL` from `.env` for the sign-in callback. You can add more callback URLs later in the app's settings on GitHub (for example your AWS address next to localhost).

## Deploying to AWS

Needs the AWS CLI (signed in) and the AWS SAM CLI.

```bash
npm run deploy
```

The script:

1. builds `.aws-build/` (app files, production dependencies, the charting library pre-compressed);
2. saves `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_CLIENT_SECRET` and `GITHUB_PUBLIC_TOKEN` (from the environment or
   `.env`) to SSM Parameter Store under `/repoledger/`;
3. runs `sam deploy` for the `repoledger` stack, passing `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`
   and `SOURCE_URL`;
4. prints the address and checks `/readyz`.

Then, once, in the GitHub App's settings: add `https://<address>/auth/callback` to its *Callback URLs* and set its
*Setup URL* to `https://<address>/auth/installed`.

Optional: `STACK_NAME`, `AWS_REGION`, and `DEPLOY_PUBLIC_URL` (when a custom domain points at the API).

### Operations

- **Health checks:** `/healthz` (process is up); `/readyz` also checks DynamoDB.
- **Logs:** CloudWatch log groups `/aws/lambda/repoledger-web` and `/aws/lambda/repoledger-worker` (30 days).
- **Run a task by hand:** `aws lambda invoke --function-name repoledger-worker --payload '{"type":"collect-all"}' --cli-binary-format raw-in-base64-out out.json`
  (also `{"type":"maintenance"}`).
- **Long collections:** a worker stops starting new repositories 90 seconds before its 15-minute limit and hands the
  rest to a fresh invocation, so any number of repositories gets collected.
- **Data is kept:** the table has point-in-time recovery and `DeletionPolicy: Retain`; deleting the stack leaves it.
- **Cost ceiling:** the HTTP API is throttled to 100 requests/s (burst 200) and the worker to 10 tasks at once.

### Optional settings

| Variable | Default | What it does |
|---|---|---|
| `RATE_LIMIT_API_PER_MIN` | `600` | API requests per client network per minute |
| `RATE_LIMIT_LOOKUPS_PER_HOUR` | `30` | New username lookups per client network per hour |
| `PUBLIC_LOOKUP_CONCURRENCY` | `3` | Lookups running at once; others wait their turn |
| `PUBLIC_PROFILE_TTL_DAYS` | `30` | Delete cached lookups not opened for this long |
| `PUBLIC_MAX_PROFILES` | `200` | Most cached lookups kept |
| `COLLECT_CONCURRENCY` | `4` | Installations `npm run collect` reads in parallel (on AWS each one is its own task) |
| `GITHUB_TIMEOUT_MS` | `20000` | Give up on a GitHub request after this long |
| `TRUST_PROXY` | `1` if `PUBLIC_URL` is https | Proxies in front of a self-hosted server (the AWS stack sets `loopback`) |

## AWS console tour

New to AWS? [See RepoLedger in the AWS Console](docs/aws-console/README.md): 8 screenshots of the running app, with the
important settings numbered and explained.

## Limits

- **New username lookups** are limited by GitHub, not AWS. A lookup costs ~7–15 GitHub requests per repository, so
  the 5,000/hour token budget covers roughly **10–20 new medium-sized accounts per hour**. Cached lookups (6 hours)
  are free.
- **Cost:** everything is pay-per-use. Lambda, API Gateway and DynamoDB on-demand have free tiers (1 M Lambda
  requests a month, 25 GB of DynamoDB storage); a small site costs cents a month.

## Scripts

| Command | What it does |
|---|---|
| `npm start` | Run the web server locally |
| `npm run collect` | Collect stats for every installation once |
| `npm run init-db` | Create the DynamoDB table (DynamoDB Local) |
| `npm run create-app` | Create the GitHub App and save its credentials |
| `npm run deploy` | Build and deploy the AWS stack |
| `npm test` | Run the test suite (set `TEST_DYNAMODB_ENDPOINT=http://localhost:8010` to include database tests) |
