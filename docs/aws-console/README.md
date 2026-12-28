# RepoLedger in the AWS Console

Screenshots of RepoLedger running on AWS. Each orange number on a picture matches the numbered explanation below it.

Private details are replaced: `123456789012` is a made-up account number, and the API, app and subscription IDs are stand-ins. Do the same before you share a screenshot of your own account.

- [The whole app: 17 resources](#the-whole-app-17-resources)
- [Two functions: one fast, one slow](#two-functions-one-fast-one-slow)
- [The worker: 15 minutes to finish](#the-worker-15-minutes-to-finish)
- [A limit on how many run at once](#a-limit-on-how-many-run-at-once)
- [One route for everything](#one-route-for-everything)
- [Backups you never have to run](#backups-you-never-have-to-run)
- [The two schedules](#the-two-schedules)
- [Secrets, kept out of the code](#secrets-kept-out-of-the-code)

## The whole app: 17 resources

**Where:** CloudFormation > Stacks > repoledger > Resources

One template made all 17 of these. This is about as small as a complete app with a database gets.

![Resources tab of the repoledger CloudFormation stack with 17 resources, the DynamoDB table row marked.](stack-resources.webp)

1. **Logical ID**: The name used in the template file.
2. **Type**: Read down this column to see the design: an API, functions, a role for each function, logs and a table.
3. **Table**: Set to `Retain` in the template: deleting the stack leaves this table, so the history is not lost.

## Two functions: one fast, one slow

**Where:** Lambda > Functions

Splitting quick work from slow work is a common serverless pattern.

![Lambda function list filtered by repoledger, showing repoledger-worker and repoledger-web.](lambda-list.webp)

1. **repoledger-web**: Answers the browser. It must be quick, so it hands slow jobs to the worker.
2. **repoledger-worker**: Collects data from GitHub in the background, which can take minutes.

## The worker: 15 minutes to finish

**Where:** Lambda > Functions > repoledger-worker > Configuration

The diagram shows **EventBridge (2)** as the trigger: two schedules start this function.

![General configuration of repoledger-worker, showing 512 MB memory, a 15 minute timeout and an EventBridge trigger.](worker-config.webp)

1. **Memory: 512 MB**: Enough here, because the function mostly waits for GitHub to answer.
2. **Timeout: 15 minutes**: The longest Lambda allows. The web function, which must answer quickly, gets 29 seconds.

## A limit on how many run at once

**Where:** Lambda > Functions > repoledger-worker > Configuration > Concurrency and recursion detection

Lambda starts more copies of a function as work arrives. Sometimes you want a ceiling.

![Concurrency settings of repoledger-worker with reserved concurrency set to 10.](worker-concurrency.webp)

1. **Reserved concurrency: 10**: At most 10 copies run at the same time. More jobs wait in a queue, which protects both the GitHub limit and the bill.

## One route for everything

**Where:** API Gateway > APIs > repoledger > Routes

API Gateway can list every path of an app, or pass everything to one function. RepoLedger does the second.

![Routes page of the repoledger HTTP API with a single $default route.](routes.webp)

1. **$default**: Catches every request and sends it to one function, where Express (a Node.js web framework) picks the page.

## Backups you never have to run

**Where:** DynamoDB > Tables > repoledger-Table-... > Backups

GitHub only keeps 14 days of traffic data, so this table can hold the only copy. That makes backups matter.

![Backups tab of the repoledger table with point-in-time recovery on and a 35 day recovery period.](ddb-backups.webp)

1. **Point-in-time recovery: On**: DynamoDB backs up continuously. The two dates below show how far back you can restore. It costs extra.

## The two schedules

**Where:** Amazon EventBridge > Scheduler > Scheduled rules (legacy)

These replace a server that would sit idle between runs.

![EventBridge scheduled rules list with the two repoledger rules marked, both enabled.](schedules.webp)

1. **WorkerFunctionCollectAll**: Every 6 hours, collects fresh traffic numbers.
2. **WorkerFunctionMaintenance**: Every hour, does the housekeeping.

## Secrets, kept out of the code

**Where:** Systems Manager > Parameter Store

Passwords and keys do not belong in code or on GitHub. The app reads them from Parameter Store when it runs. This list shows names only, never values.

![Parameter Store list filtered by repoledger, showing two SecureString parameters. No values are shown.](ssm.webp)

1. **Name**: Written like a path. The function has permission to read only what is under `/repoledger/`.
2. **Type: SecureString**: The value is stored encrypted. Use it for anything secret; `String` is for ordinary settings.
