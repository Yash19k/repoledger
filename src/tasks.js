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
  return { pruned };
}

/**
 * Run one task to completion and record it for the admin console's Jobs page (type, trigger, duration, result).
 * `shouldStop()` turns true when the worker is about to run out of time.
 */
async function run(task, opts = {}) {
  const metrics = require("./metrics");
  const started = Date.now();
  const type = (task && task.type) || "unknown";
  try {
    const detail = await runTask(task, opts);
    await metrics.recordTask({ type, trigger: task && task.trigger, ok: true, ms: Date.now() - started, detail: describe(task, detail) });
    return detail;
  } catch (e) {
    await metrics.recordTask({ type, trigger: task && task.trigger, ok: false, ms: Date.now() - started, detail: describe(task), error: e.message });
    await metrics.recordError("worker", `task ${type}`, e);
    throw e;
  } finally {
    await metrics.flush();
  }
}

function describe(task, result) {
  if (!task) return null;
  const parts = [];
  if (task.installationId) parts.push(`installation ${task.installationId}`);
  if (task.login) parts.push(`@${task.login}`);
  if (task.from) parts.push(`from repo ${task.from}`);
  if (result && typeof result === "object") {
    if (result.repos != null) parts.push(`${result.repos} repos`);
    if (result.resumeFrom != null) parts.push(`continued at ${result.resumeFrom}`);
    if (result.installations != null) parts.push(`${result.installations} installations`);
    if (result.pruned != null) parts.push(`${result.pruned} old lookups deleted`);
    if (result.skipped) parts.push(result.skipped);
  }
  return parts.join(", ") || null;
}

async function runTask(task, { shouldStop = () => false } = {}) {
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
          await dispatch({ type: "collect", installationId: id, from: result.resumeFrom, trigger: "resume" });
        }
        return result;
      } finally {
        if (!resumed) await db.clearCollecting(id).catch(() => {});
      }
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
