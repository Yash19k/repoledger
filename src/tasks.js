/**
 * Background work: public lookups, collections and housekeeping.
 *
 * On AWS the web function hands each task to the worker function (an asynchronous Lambda invoke), because a Lambda
 * is frozen as soon as it has answered the request. Locally (no WORKER_FUNCTION) tasks run inside this process.
 *
 * Tasks:
 *   { type: "lookup", login }                   refresh a public lookup claimed with db.startJob
 *   { type: "collect", installationId, from? }  collect one installation (from = repo index to resume at)
 *   { type: "collect-all" }                     schedule: drop uninstalled accounts, then fan out one "collect" each
 *   { type: "maintenance" }                     schedule: prune old cached lookups
 */

const config = require("./config");
const log = require("./log");

let lambda = null;

async function dispatch(task) {
  if (config.WORKER_FUNCTION) {
    const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");
    lambda ||= new LambdaClient({ region: config.AWS_REGION });
    await lambda.send(
      new InvokeCommand({
        FunctionName: config.WORKER_FUNCTION,
        InvocationType: "Event",
        Payload: Buffer.from(JSON.stringify(task)),
      })
    );
    return;
  }
  setImmediate(() => run(task).catch((e) => log.error(`Task ${task.type} failed: ${e.message}`)));
}

/** Hourly housekeeping: cached lookups nobody opens any more. (Sessions and jobs expire by TTL.) */
async function maintenance() {
  const db = require("./db");
  const lookup = require("./public-lookup");
  const pruned = await db.pruneProfiles(config.PUBLIC_PROFILE_TTL_DAYS, await lookup.runningLogins(), config.PUBLIC_MAX_PROFILES);
  if (pruned) log.info(`Deleted ${pruned} old cached lookup(s).`);
}

/** Run one task to completion. `shouldStop()` turns true when the worker is about to run out of time. */
async function run(task, { shouldStop = () => false } = {}) {
  const db = require("./db");
  const collector = require("./collector");
  switch (task && task.type) {
    case "lookup":
      return require("./public-lookup").run(task.login, { shouldStop });
    case "collect": {
      const id = task.installationId;
      let resumed = false;
      try {
        const result = await collector.collectInstallationById(id, { from: task.from || 0, shouldStop });
        if (result && result.resumeFrom != null) {
          resumed = true;
          await dispatch({ type: "collect", installationId: id, from: result.resumeFrom });
        }
      } finally {
        if (!resumed) await db.clearCollecting(id).catch(() => {});
      }
      return;
    }
    case "collect-all":
      return collector.run({ fanOut: true });
    case "maintenance":
      return maintenance();
    default:
      throw new Error(`Unknown task: ${JSON.stringify(task)}`);
  }
}

module.exports = { dispatch, run, maintenance };
