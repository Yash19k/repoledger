/**
 * Public username lookups: public repos only, no traffic.
 * Results are cached in the database and refreshed in the background when stale. The web function claims a job
 * and hands it to the worker (tasks.js); both read the job's progress from the database.
 */

const config = require("./config");
const db = require("./db");
const log = require("./log");
const github = require("./github");
const { collectRepo } = require("./collect-repo");

const LOGIN_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const KEEP_RESULT_MS = 60 * 1000;
// A "running" job older than this was abandoned (the worker stops itself well before 15 minutes).
const STALE_MS = 16 * 60 * 1000;
// Requests always kept back for sign-ins and other lookups: 10% of the hourly limit, at most 300.
const MAX_RESERVE = 300;

const isValidLogin = (login) => typeof login === "string" && LOGIN_RE.test(login);

/** The lookup job for `login`: running, or a result from the last minute. Null when there is none. */
async function status(login) {
  let job;
  try {
    job = await db.getJob(login);
  } catch (e) {
    log.error(`Lookup status for ${login} failed: ${e.message}`);
    return null;
  }
  if (!job) return null;
  if (job.state === "running") return Date.now() - job.startedAt > STALE_MS ? null : job;
  return Date.now() - job.finishedAt > KEEP_RESULT_MS ? null : job;
}

/** Logins with a lookup running right now. */
const runningLogins = () => db.runningJobs(STALE_MS);

/** True when another lookup may start now. */
async function hasCapacity() {
  if (config.PUBLIC_LOOKUP_CONCURRENCY <= 0) return false;
  try {
    return (await runningLogins()).length < config.PUBLIC_LOOKUP_CONCURRENCY;
  } catch (e) {
    log.error(`Counting running lookups failed: ${e.message}`);
    return true; // the per-network limit still applies
  }
}

function isStale(profile) {
  if (!profile || !profile.fetched_at) return true;
  return Date.now() - new Date(profile.fetched_at).getTime() > config.PUBLIC_CACHE_HOURS * 3600 * 1000;
}

/** True when the shared GitHub budget is down to its reserve. */
function budgetLow() {
  const limit = github.publicRateLimit();
  const reserve = limit ? Math.min(MAX_RESERVE, Math.ceil(limit * 0.1)) : MAX_RESERVE;
  return github.publicRateRemaining() < reserve;
}

function stopError(code) {
  const e = new Error(code);
  e.code = code;
  return e;
}

async function refreshProfile(login, shouldStop) {
  if (budgetLow()) throw stopError("busy");
  const gh = github.publicClient();
  const user = await gh.json(`/users/${encodeURIComponent(login)}`);
  const all = await gh.paginate(`/users/${encodeURIComponent(login)}/repos?type=owner&sort=pushed&per_page=100`, null, {
    maxPages: 5,
  });
  const repos = all.filter((r) => !r.fork && !r.private).slice(0, config.PUBLIC_MAX_REPOS);
  await db.setJobTotal(login, repos.length);

  const removed = await db.replaceProfile(user, repos);
  if (removed.length) await db.purgeRepos(removed);

  // A few repos at a time keeps lookups quick without hammering the API.
  // Stop as soon as the budget runs low: one big account mustn't use up everyone else's lookups.
  let next = 0;
  let stopped = null;
  async function worker() {
    while (next < repos.length && !stopped) {
      if (budgetLow()) {
        stopped = "busy";
        break;
      }
      if (shouldStop()) {
        stopped = "timeout";
        break;
      }
      const repo = repos[next++];
      try {
        await collectRepo(gh, repo, { traffic: false });
      } catch (e) {
        log.error(`Public lookup ${login}: ${repo.full_name} failed: ${e.message}`);
      }
      await db.addJobDone(login).catch(() => {});
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  if (stopped) throw stopError(stopped);
  await db.markProfileFetched(user.login);
}

/**
 * Run a claimed lookup to the end and record how it went. Runs in the worker (or in-process locally).
 * `shouldStop()` turns true when the worker is about to run out of time.
 */
async function run(login, { shouldStop = () => false } = {}) {
  const key = login.toLowerCase();
  const metrics = require("./metrics");
  try {
    await refreshProfile(login, shouldStop);
    await db.finishJob(key, "done");
    metrics.event("lk_done");
  } catch (e) {
    if (e.status === 404) {
      metrics.event("lk_nf");
      await db.finishJob(key, "not_found").catch(() => {});
      await db.deleteProfile(key).then(db.purgeRepos).catch(() => {});
      return;
    }
    const message =
      e.code === "busy" || e.status === 403 || e.status === 429
        ? "GitHub's rate limit was reached. Try again in a few minutes."
        : e.code === "timeout"
          ? "This lookup took too long. Try again shortly."
          : "Couldn't reach GitHub. Try again shortly.";
    log.error(`Public lookup ${login} failed: ${e.message}`);
    metrics.event("lk_err");
    await db.finishJob(key, "error", message).catch(() => {});
  }
}

/** Start a background refresh (callers check hasCapacity first). */
async function start(login, trigger = "user") {
  const key = login.toLowerCase();
  // Someone else may have started this very lookup a moment ago: then there's nothing to do.
  if (!(await db.startJob(key, STALE_MS))) return true;
  try {
    await require("./tasks").dispatch({ type: "lookup", login, trigger });
  } catch (e) {
    log.error(`Starting lookup ${login} failed: ${e.message}`);
    await db.finishJob(key, "error", "Couldn't start the lookup. Try again shortly.").catch(() => {});
  }
  return true;
}

module.exports = { isValidLogin, status, start, run, isStale, hasCapacity, runningLogins, budgetLow, STALE_MS };
