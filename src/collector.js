/**
 * Scheduled collector — runs for every account that installed the GitHub App.
 * Run standalone:  npm run collect
 */

const config = require("./config");
const db = require("./db");
const log = require("./log");
const github = require("./github");
const { collectRepo } = require("./collect-repo");

function fromApi(inst) {
  return {
    id: inst.id,
    account_id: inst.account.id,
    account_login: inst.account.login,
    account_type: inst.account.type,
    suspended: !!inst.suspended_at,
  };
}

// Installations whose owner deleted their data while a collection was running in this process. Collections in
// another process (the AWS worker) see the database marker instead.
const cancelled = new Set();
/** Stop any running collection for this installation and clean up whatever it writes afterwards. */
function cancel(installationId) {
  cancelled.add(installationId);
  return db.markCancelled(installationId).catch((e) => log.error(`Marking ${installationId} cancelled failed: ${e.message}`));
}

async function isCancelled(installationId) {
  if (cancelled.has(installationId)) return true;
  try {
    return await db.isCancelled(installationId);
  } catch {
    return false;
  }
}

/**
 * Refresh one installation's repo list and collect stats for each repo, starting at repo index `from`.
 * When `shouldStop()` turns true (the worker is running out of time) it returns { resumeFrom } so the caller can
 * continue in a fresh run; otherwise it returns {}.
 */
async function syncInstallation(inst, { from = 0, shouldStop = () => false } = {}) {
  const metrics = require("./metrics");
  const row = fromApi(inst);
  const touched = []; // repos this run may write stats for
  const started = Date.now();
  let collected = 0;
  let failed = false;
  try {
    await db.upsertInstallation(row);
    if (row.suspended) {
      log.info(`Skipping suspended installation ${row.id} (${row.account_login})`);
      return { skipped: "suspended" };
    }
    if (await accountBlocked(row.account_id)) {
      log.info(`Skipping installation ${row.id} (${row.account_login}): the account is blocked`);
      return { skipped: "account blocked" };
    }

    const gh = github.installationClient(row.id);
    const repos = await gh.paginate("/installation/repositories?per_page=100", "repositories");
    repos.sort((a, b) => (a.full_name < b.full_name ? -1 : 1)); // a stable order, so a resumed run skips the right ones
    touched.push(...repos.map((r) => r.full_name));
    const removed = await db.replaceInstallationRepos(
      row.id,
      repos.map((r) => ({ repo: r.full_name, private: r.private }))
    );
    if (removed.length) {
      log.info(`  ${removed.length} repo(s) removed from installation ${row.id}; deleting their stats`);
      await db.purgeRepos(removed);
    }

    log.info(`Installation ${row.id} (${row.account_login}): ${repos.length} repos${from ? `, resuming at ${from}` : ""}`);
    for (let i = from; i < repos.length; i++) {
      if (await isCancelled(row.id)) return {};
      if (shouldStop()) {
        log.info(`  out of time; continuing installation ${row.id} at repo ${i} in a new run`);
        return { resumeFrom: i };
      }
      try {
        await collectRepo(gh, repos[i], { traffic: true });
        collected++;
      } catch (e) {
        log.error(`Unexpected error collecting ${repos[i].full_name}: ${e.message}`);
      }
    }
    if (!(await isCancelled(row.id))) await db.markInstallationCollected(row.id);
    return { repos: repos.length };
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    metrics.event(failed ? "col_fail" : "col_ok");
    metrics.hour({ col_repos: collected, col_ms: Date.now() - started });
    if (await isCancelled(row.id)) {
      cancelled.delete(row.id);
      // The owner deleted their data mid-run. This run may have re-created the installation row or written stats
      // after the delete, so remove everything it could have touched, even if the run failed part-way.
      const covered = await db.deleteInstallation(row.id);
      await db.purgeRepos([...new Set([...covered, ...touched])]);
      await db.clearCancelled(row.id).catch(() => {});
    }
  }
}

/** Blocked from the admin console: their installation is left alone until they're unblocked. */
async function accountBlocked(accountId) {
  try {
    const u = await db.getUser(accountId);
    return !!(u && u.blocked);
  } catch {
    return false;
  }
}

async function collectInstallationById(installationId, opts) {
  const inst = await github.appClient().json(`/app/installations/${installationId}`);
  return syncInstallation(inst, opts);
}

/** Run `fn` over `items` with at most `limit` running at once. */
async function eachLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Collect every installation. With `fanOut` (the AWS worker) each installation becomes its own task, so a big
 * account can't push the others past the worker's 15-minute limit; otherwise they run here, a few at a time.
 */
async function run({ fanOut = false } = {}) {
  const installs = await github.appClient().paginate("/app/installations?per_page=100");
  log.info(`Found ${installs.length} installation(s)`);

  // Accounts that uninstalled the app: delete their data.
  const live = new Set(installs.map((i) => i.id));
  for (const id of await db.listInstallationIds()) {
    if (live.has(id)) continue;
    log.info(`Installation ${id} was removed; deleting its data`);
    const repos = await db.deleteInstallation(id);
    await db.purgeRepos(repos);
  }

  // Least recently collected first: if a run is cut short, the next one starts with whoever was skipped.
  const lastCollected = await db.installationCollectedTimes();
  installs.sort((a, b) => (lastCollected.get(a.id) || 0) - (lastCollected.get(b.id) || 0));

  if (fanOut) {
    const tasks = require("./tasks");
    for (const inst of installs) {
      await db.upsertInstallation(fromApi(inst));
      if (inst.suspended_at) continue;
      await db.markCollecting(inst.id).catch(() => {});
      await tasks.dispatch({ type: "collect", installationId: inst.id, trigger: "collect-all" });
    }
    log.info(`Started collection for ${installs.length} installation(s).`);
    return { installations: installs.length };
  }

  // Every installation has its own GitHub rate limit, so several can be collected at once.
  await eachLimit(installs, config.COLLECT_CONCURRENCY, async (inst) => {
    try {
      await syncInstallation(inst);
    } catch (e) {
      log.error(`Installation ${inst.id} (${inst.account?.login}) failed: ${e.message}`);
    }
  });
  log.info("Collection complete.");
  return { installations: installs.length };
}

module.exports = { run, collectInstallationById, syncInstallation, cancel, eachLimit };

if (require.main === module) {
  run()
    .catch((e) => {
      log.error(e.message);
      process.exitCode = 1;
    })
    .finally(() => db.closePool());
}
