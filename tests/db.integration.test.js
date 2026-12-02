/**
 * Integration tests against a real DynamoDB (DynamoDB Local). Skipped unless TEST_DYNAMODB_ENDPOINT is set:
 *
 *     docker run -d -p 8010:8000 --name repoledger-dynamodb amazon/dynamodb-local
 *     TEST_DYNAMODB_ENDPOINT=http://localhost:8010 npm test
 *
 * Each run creates its own throwaway table, so it never touches real data.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const endpoint = process.env.TEST_DYNAMODB_ENDPOINT;
const skip = !endpoint ? "set TEST_DYNAMODB_ENDPOINT to run database tests" : false;
const TABLE = `repoledger_test_${crypto.randomBytes(4).toString("hex")}`;

if (endpoint) {
  process.env.DYNAMODB_ENDPOINT = endpoint;
  process.env.TABLE_NAME = TABLE;
  process.env.PUBLIC_URL = "http://localhost:8600";
  delete process.env.WORKER_FUNCTION;
  // DynamoDB Local accepts any credentials; never use real ones here.
  process.env.AWS_ACCESS_KEY_ID = "local";
  process.env.AWS_SECRET_ACCESS_KEY = "local";
  delete process.env.AWS_SESSION_TOKEN;
  delete process.env.AWS_PROFILE;
  // Never reach GitHub from these tests, whatever .env says.
  for (const k of ["GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY", "GITHUB_PUBLIC_TOKEN", "GH_TOKEN"]) {
    process.env[k] = "";
  }
}

const db = endpoint ? require("../src/db") : null;
const { QueryCommand, UpdateCommand } = endpoint ? require("@aws-sdk/lib-dynamodb") : {};
const { DeleteTableCommand } = endpoint ? require("@aws-sdk/client-dynamodb") : {};

/** Items in a repo's partition whose sort key starts with `prefix`. */
async function count(repo, prefix) {
  const res = await db.client().send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :p)",
      ExpressionAttributeValues: { ":pk": `R#${repo}`, ":p": prefix },
      Select: "COUNT",
    })
  );
  return res.Count;
}

/** Pretend a profile was last opened (and fetched) `hoursAgo` hours ago. */
function age(login, hoursAgo, { fetched = true } = {}) {
  const when = new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString();
  return db.client().send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { pk: `P#${login}`, sk: "META" },
      UpdateExpression: fetched ? "SET last_viewed_at = :w, fetched_at = :w" : "SET last_viewed_at = :w",
      ExpressionAttributeValues: { ":w": when },
    })
  );
}

const profileLogins = async () => {
  const res = await db.client().send(
    new QueryCommand({ TableName: TABLE, IndexName: "gsi1", KeyConditionExpression: "gsi1pk = :k", ExpressionAttributeValues: { ":k": "PROFILE" } })
  );
  return res.Items.map((i) => i.login).sort();
};

const clearProfiles = async () => {
  for (const login of await profileLogins()) await db.purgeRepos(await db.deleteProfile(login));
};

before(async () => {
  if (skip) return;
  assert.equal(await require("../scripts/init-db").migrate(), true);
});

after(async () => {
  if (skip) return;
  await db.client().send(new DeleteTableCommand({ TableName: TABLE })).catch(() => {});
  await db.closePool();
});

/** A signed-in owner with one installation covering `repos`. Returns their session token. */
async function seedOwner(userId, login, repos) {
  await db.upsertUser({ id: userId, login, avatar_url: null });
  await db.upsertInstallation({ id: userId * 10, account_id: userId, account_login: login, account_type: "User", suspended: false });
  await db.replaceInstallationRepos(userId * 10, repos.map((r) => ({ repo: r, private: false })));
  const token = crypto.randomBytes(16).toString("hex");
  await db.createSession(userId, crypto.createHash("sha256").update(token).digest("hex"), new Date(Date.now() + 86400000));
  return token;
}

test("the table setup script is safe to run again", { skip }, async () => {
  assert.equal(await require("../scripts/init-db").migrate(), false);
});

test("sessions: valid ones load, expired ones don't, and deleting a user ends them", { skip }, async () => {
  await db.upsertUser({ id: 1, login: "alice", avatar_url: null });
  await db.createSession(1, "live", new Date(Date.now() + 60000));
  await db.createSession(1, "dead", new Date(Date.now() - 60000));
  assert.equal((await db.getSessionUser("live")).login, "alice");
  assert.equal(await db.getSessionUser("dead"), null);
  await db.deleteSession("dead");
  await db.deleteUser(1);
  assert.equal(await db.getSessionUser("live"), null, "deleting a user removes their sessions");
});

test("installations: found by account, with repo counts, and read back consistently", { skip }, async () => {
  await seedOwner(11, "ida", ["ida/a", "ida/b", "ida/c"]);
  const [inst] = await db.installationsForUser(11);
  assert.equal(inst.id, 110);
  assert.equal(inst.repo_count, 3);
  assert.equal(inst.last_collected_at, null);
  assert.deepEqual(await db.visibleReposForUser(11), ["ida/a", "ida/b", "ida/c"]);
  await db.markCollecting(110);
  assert.ok((await db.getInstallation(110)).collecting_since);
  await db.clearCollecting(110);
  await db.markInstallationCollected(110);
  const after = await db.getInstallation(110);
  assert.equal(after.collecting_since, null);
  assert.ok(after.last_collected_at);
  assert.ok((await db.listInstallationIds()).includes(110));
  assert.ok((await db.installationCollectedTimes()).get(110) > 0);
});

test("updating a deleted installation doesn't bring it back", { skip }, async () => {
  await db.upsertInstallation({ id: 120, account_id: 12, account_login: "jo", account_type: "User", suspended: false });
  await db.deleteInstallation(120);
  await db.markInstallationCollected(120);
  await db.markCollecting(120);
  assert.equal(await db.getInstallation(120), null);
});

test("removing a repo deletes its traffic but keeps public stats a lookup still lists", { skip }, async () => {
  await seedOwner(2, "bob", ["bob/kept", "bob/listed"]);
  for (const r of ["bob/kept", "bob/listed"]) {
    await db.upsertViews(r, [{ date: "2026-01-01", total: 5, uniques: 2 }]);
    await db.upsertReferrers(r, [{ referrer: "x.example", total: 1, uniques: 1 }]);
    await db.upsertStarStats(r, "2026-01-01", 3);
  }
  await db.replaceProfile({ login: "bob", id: 2, type: "User", public_repos: 1 }, [{ full_name: "bob/listed", stargazers_count: 3 }]);

  const removed = await db.replaceInstallationRepos(20, []);
  assert.deepEqual(removed.sort(), ["bob/kept", "bob/listed"]);
  await db.purgeRepos(removed);

  assert.equal(await count("bob/kept", "V#"), 0);
  assert.equal(await count("bob/listed", "V#"), 0, "traffic is private: gone once untracked");
  assert.equal(await count("bob/listed", "SNAP#referrers"), 0);
  assert.equal(await count("bob/kept", "S#"), 0);
  assert.equal(await count("bob/listed", "S#"), 1, "public stats stay while a lookup lists the repo");
});

test("a scheduled run and 'Collect now' can write the repo list at the same time", { skip }, async () => {
  await db.upsertInstallation({ id: 30, account_id: 3, account_login: "cat", account_type: "User", suspended: false });
  const repos = Array.from({ length: 50 }, (_, i) => ({ repo: `cat/r${i}`, private: i % 2 === 0 }));
  await Promise.all(Array.from({ length: 6 }, () => db.replaceInstallationRepos(30, repos)));
  assert.equal((await db.installationsForUser(3))[0].repo_count, 50);
});

test("snapshots show only each repo's latest collection", { skip }, async () => {
  await db.upsertReferrers("d/x", [{ referrer: "old.example", total: 1, uniques: 1 }]);
  await db.upsertReferrers("d/x", [{ referrer: "news.ycombinator.com", total: 9, uniques: 7 }]);
  const rows = await db.getReferrers(["d/x"]);
  assert.deepEqual(rows.map((r) => r.referrer), ["news.ycombinator.com"]);
  assert.deepEqual(rows[0], { repo: "d/x", referrer: "news.ycombinator.com", total_count: 9, unique_count: 7 });
  await db.upsertPopularPaths("d/x", [{ path: "/d/x/blob/main/README.md", total: 4, uniques: 3 }]);
  assert.equal((await db.getPopularPaths(["d/x"]))[0].total_count, 4);
  await db.upsertContributors("d/x", [{ author: "dee", total: 12 }]);
  assert.deepEqual(await db.getContributors(["d/x", "no/such"]), [{ repo: "d/x", author: "dee", total_commits: 12 }]);
});

test("date-range reads return rows across repos, ordered by date", { skip }, async () => {
  await db.upsertViews("e/one", [
    { date: "2026-02-02", total: 2, uniques: 1 },
    { date: "2026-03-05", total: 9, uniques: 9 },
  ]);
  await db.upsertViews("e/two", [{ date: "2026-02-01", total: 1, uniques: 1 }]);
  await db.upsertCommitActivity("e/one", [{ week_start: "2026-02-01", total: 4, additions: 10, deletions: 2 }]);
  await db.upsertIssuePrStats("e/one", "2026-02-03", 1, 2, 3, 4);
  const views = await db.getViews(["e/one", "e/two"], "2026-02-01", "2026-02-28");
  assert.deepEqual(views, [
    { repo: "e/two", date: "2026-02-01", total_views: 1, unique_visitors: 1 },
    { repo: "e/one", date: "2026-02-02", total_views: 2, unique_visitors: 1 },
  ]);
  assert.deepEqual(await db.getCommitActivity(["e/one"], "2026-01-01", "2026-12-31"), [
    { repo: "e/one", week_start: "2026-02-01", total_commits: 4, additions: 10, deletions: 2 },
  ]);
  assert.deepEqual(await db.getIssuePrStats(["e/one"], "2026-02-03", "2026-02-03"), [
    { repo: "e/one", snapshot_date: "2026-02-03", open_issues: 1, closed_issues: 2, open_prs: 3, merged_prs: 4 },
  ]);
  assert.equal(await db.hasStarHistory("e/one"), false);
  await db.insertStarHistory("e/one", [{ date: "2026-01-01", stars: 1 }, { date: "2026-01-09", stars: 2 }]);
  assert.equal(await db.hasStarHistory("e/one"), true);
  assert.equal((await db.getStarStats(["e/one"], "2026-01-01", "2026-01-31")).length, 2);
});

test("a repo its owner made private never appears in public lookups", { skip }, async () => {
  await db.replaceProfile({ login: "Eve", id: 5, type: "User", public_repos: 2 }, [
    { full_name: "eve/open", stargazers_count: 1 },
    { full_name: "eve/secret", stargazers_count: 1 },
  ]);
  await db.upsertInstallation({ id: 50, account_id: 5, account_login: "eve", account_type: "User", suspended: false });
  await db.replaceInstallationRepos(50, [{ repo: "eve/secret", private: true }]);
  assert.deepEqual((await db.profileRepos("eve")).map((r) => r.repo), ["eve/open"]);
  assert.equal((await db.getProfile("EVE")).display_login, "Eve");
});

test("profile views are recorded at most once an hour", { skip }, async () => {
  await db.replaceProfile({ login: "fay", id: 6, type: "User", public_repos: 0 }, []);
  assert.equal((await db.touchProfile("fay")).rowCount, 1);
  assert.equal((await db.touchProfile("FAY")).rowCount, 0);
  await age("fay", 2, { fetched: false });
  assert.equal((await db.touchProfile("fay")).rowCount, 1);
  assert.equal((await db.touchProfile("nobody-here")).rowCount, 0, "never creates a profile");
});

test("old cached lookups are pruned with their stats; recent and running ones stay", { skip }, async () => {
  await clearProfiles(); // start clean: earlier tests leave unfinished lookups, which would be pruned too
  const mk = async (login, viewedDaysAgo, fetched = true) => {
    await db.replaceProfile({ login, id: 1, type: "User", public_repos: 1 }, [{ full_name: `${login}/r`, stargazers_count: 1 }]);
    await db.upsertStarStats(`${login}/r`, "2026-01-01", 1);
    if (fetched) await db.markProfileFetched(login);
    if (viewedDaysAgo != null) await age(login, viewedDaysAgo * 24);
  };
  await mk("stale", 40);
  await mk("fresh", 2);
  await mk("broken", null, false); // a lookup that never finished
  await mk("inflight", null, false); // a lookup running right now
  await mk("tracked", 40);
  await seedOwner(7, "tracked", ["tracked/r"]); // its owner signed in: stats stay for them

  const pruned = await db.pruneProfiles(30, ["InFlight"]);
  assert.equal(pruned, 3);
  assert.deepEqual(await profileLogins(), ["fresh", "inflight"]);
  assert.equal(await count("stale/r", "S#"), 0);
  assert.equal(await count("tracked/r", "S#"), 1);
});

test("cached lookups are capped, dropping the least recently opened first", { skip }, async () => {
  await clearProfiles();
  for (let i = 1; i <= 6; i++) {
    await db.replaceProfile({ login: `cap${i}`, id: i, type: "User", public_repos: 0 }, []);
    await db.markProfileFetched(`cap${i}`);
    await age(`cap${i}`, i, { fetched: false });
  }
  // cap6 is the oldest but running right now, so it's skipped; the cap of 3 keeps cap1..cap3.
  assert.equal(await db.pruneProfiles(30, ["cap6"], 3), 2);
  assert.deepEqual(await profileLogins(), ["cap1", "cap2", "cap3", "cap6"]);
});

test("lookup jobs: one claim at a time, progress, results and the running list", { skip }, async () => {
  assert.equal(await db.startJob("Zed", 60000), true);
  assert.equal(await db.startJob("zed", 60000), false, "already running");
  await db.setJobTotal("zed", 3);
  await Promise.all([db.addJobDone("zed"), db.addJobDone("zed")]);
  let job = await db.getJob("ZED");
  assert.equal(job.state, "running");
  assert.deepEqual([job.done, job.total], [2, 3]);
  assert.deepEqual(await db.runningJobs(60000), ["zed"]);
  await db.finishJob("zed", "error", "nope");
  job = await db.getJob("zed");
  assert.equal(job.state, "error");
  assert.equal(job.message, "nope");
  assert.ok(job.finishedAt > 0);
  assert.deepEqual(await db.runningJobs(60000), []);
  assert.equal(await db.startJob("zed", 60000), true, "a finished job can be claimed again");
  // An abandoned job (its worker died) can be taken over once it's stale.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await db.startJob("zed", 10), true);
  await db.finishJob("zed", "done");
});

test("rate-limit counters are shared and count per window", { skip }, async () => {
  const a = await db.hitRateLimit("t", "1.2.3.4", 60000);
  const b = await db.hitRateLimit("t", "1.2.3.4", 60000);
  const other = await db.hitRateLimit("t", "5.6.7.8", 60000);
  assert.deepEqual([a.count, b.count, other.count], [1, 2, 1]);
  assert.ok(a.resetMs > Date.now() && a.resetMs <= Date.now() + 60000);
});

test("cancel markers", { skip }, async () => {
  assert.equal(await db.isCancelled(99), false);
  await db.markCancelled(99);
  assert.equal(await db.isCancelled(99), true);
  await db.clearCancelled(99);
  assert.equal(await db.isCancelled(99), false);
});

test("end to end: the owner dashboard and public lookups read real data", { skip }, async () => {
  const { createApp } = require("../server");
  const repos = Array.from({ length: 25 }, (_, i) => `gus/r${String(i).padStart(2, "0")}`);
  const token = await seedOwner(8, "gus", repos);
  for (const r of repos) {
    await db.upsertViews(r, [
      { date: "2026-03-01", total: 10, uniques: 4 },
      { date: "2026-03-02", total: 20, uniques: 6 },
    ]);
    await db.upsertStarStats(r, "2026-03-02", 7);
  }
  await db.upsertPopularPaths("gus/r00", [{ path: "/gus/r00/wiki", total: 3, uniques: 2 }]);
  await db.replaceProfile({ login: "gus", id: 8, type: "User", public_repos: 25 }, repos.map((r) => ({ full_name: r, stargazers_count: 7 })));
  await db.markProfileFetched("gus");

  const server = createApp().listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { cookie: `rl_session=${token}` };
  try {
    const me = await (await fetch(`${base}/api/me`, { headers })).json();
    assert.equal(me.repo_count, 25);
    assert.equal(me.has_data, true);
    assert.equal(me.collecting, false);

    const qs = new URLSearchParams({ start: "2026-03-01", end: "2026-03-31" });
    repos.slice(0, 22).forEach((r) => qs.append("repo", r));
    const data = await (await fetch(`${base}/api/data?${qs}`, { headers })).json();
    assert.equal(new Set(data.views.map((v) => v.repo)).size, 22);
    assert.equal(data.views.length, 44);
    assert.equal(data.paths[0].path, "/gus/r00/wiki");

    const pub = await (await fetch(`${base}/api/public/GUS`)).json();
    assert.equal(pub.status, "ready");
    assert.equal(pub.repos.length, 25);
    const pubData = await (await fetch(`${base}/api/public/gus/data?start=2026-03-01&end=2026-03-31`)).json();
    assert.equal(pubData.stars.length, 25);
    assert.equal(pubData.views, undefined, "public lookups never include traffic");

    const nobody = await fetch(`${base}/api/data?start=2026-03-01&end=2026-03-31`, { headers: { cookie: "rl_session=forged" } });
    assert.equal(nobody.status, 401);
    assert.equal((await fetch(`${base}/readyz`)).status, 200);

    // Account deletion removes the user, their session and their traffic.
    require("../src/github").uninstall = async () => {}; // GitHub confirms the uninstall
    const del = await fetch(`${base}/api/account/delete`, { method: "POST", headers: { ...headers, origin: "http://localhost:8600" } });
    assert.equal(del.status, 200);
    assert.equal(await db.getSessionUser(crypto.createHash("sha256").update(token).digest("hex")), null);
    assert.equal(await count("gus/r00", "V#"), 0);
    assert.equal(await count("gus/r00", "S#"), 1, "public stats stay while the lookup lists the repo");
  } finally {
    server.close();
  }
});

test("analytics: page views, visitors, online now and server counters add up", { skip }, async () => {
  const metrics = require("../src/metrics");
  const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36";
  const vid = crypto.randomBytes(16).toString("hex");
  await metrics.beacon({ vid, event: "view", page: "landing", ref: "https://news.ycombinator.com/", lang: "en-IN", first: true }, { userAgent: ua });
  await metrics.beacon({ vid, event: "view", page: "profile", login: "Octocat" }, { userAgent: ua });
  await metrics.beacon({ vid, event: "beat", page: "profile", secs: 30 }, { userAgent: ua });
  metrics.request({ route: "GET /api/data", status: 200, ms: 40 });
  metrics.request({ route: "GET /api/data", status: 500, ms: 900 });
  metrics.event("signin");
  await metrics.flush();

  const live = await metrics.live();
  assert.equal(live.online, 1);
  assert.equal(live.visitors[0].page, "profile");
  const a = await metrics.analytics("24h", "UTC");
  assert.equal(a.totals.visitors, 1);
  assert.equal(a.totals.page_views, 2);
  assert.equal(a.totals.new_visitors, 1);
  assert.equal(a.totals.avg_secs, 30);
  // Earlier tests in this file made requests through the server too.
  assert.ok(a.totals.requests >= 2);
  assert.ok(a.totals.errors_5xx >= 1);
  assert.ok(a.totals.signins >= 1);
  assert.deepEqual(a.referrers, [{ name: "news.ycombinator.com", n: 1 }]);
  assert.deepEqual(a.profiles, [{ name: "octocat", n: 1 }]);
  assert.equal(a.browsers[0].name, "Chrome");
  const data = a.endpoints.find((e) => e.route === "GET /api/data");
  assert.ok(data && data.errors >= 1);
  assert.equal(a.series.length, 24);

  await metrics.recordTask({ type: "maintenance", trigger: "schedule", ok: true, ms: 12, detail: "0 old lookups deleted" });
  await metrics.recordError("web", "GET /x", new Error("boom"));
  assert.equal((await metrics.listTasks(1))[0].type, "maintenance");
  assert.equal((await metrics.listErrors(1))[0].message, "boom");
});

test("admin store: blocking signs a user out, roles and the audit log", { skip }, async () => {
  const store = require("../src/admin-store");
  await db.upsertUser({ id: 777, login: "mallory", avatar_url: null });
  const token = crypto.randomBytes(32).toString("hex");
  await db.createSession(777, token, new Date(Date.now() + 86400e3), "Firefox on Linux");
  assert.equal((await db.getSessionUser(token)).login, "mallory");
  const m = (await store.listUsers()).find((u) => u.id === 777);
  assert.equal(m.sessions, 1);
  assert.equal((await store.getUserDetail(777)).sessions[0].device, "Firefox on Linux");

  await store.setBlocked(777, true, { reason: "spam", by: "boss" });
  assert.equal(await db.getSessionUser(token), null, "blocked users are signed out");
  assert.equal((await store.getUserDetail(777)).sessions.length, 0);
  await store.setBlocked(777, false);
  assert.equal((await db.getUser(777)).blocked, undefined);

  await store.setRole(777, "viewer");
  assert.equal((await db.getUser(777)).role, "viewer");

  await store.audit({ actor: { id: 1, login: "boss" }, action: "user.block", target: "user:777", detail: "spam" });
  const log = await store.auditLog({ months: 1 });
  assert.equal(log[0].action, "user.block");
  assert.equal(log[0].actor_login, "boss");
});

test("settings: saved flags and block lists reach every server", { skip }, async () => {
  const settings = require("../src/settings");
  await settings.save({ maintenance: true, announcement: { text: "  Back soon  ", tone: "warning" } }, "boss");
  const s = await settings.get();
  assert.equal(s.maintenance, true);
  assert.deepEqual(settings.activeAnnouncement(s), { text: "Back soon", tone: "warning" });
  await settings.save({ announcement: { text: "old", until: "2000-01-01T00:00:00Z" } }, "boss");
  assert.equal(settings.activeAnnouncement(await settings.get()), null, "expired announcements disappear");
  await settings.save({ maintenance: false, announcement: null }, "boss");

  await settings.blockNetwork("198.51.100.9", { reason: "flood", hours: 1, by: "boss" });
  assert.equal(await settings.isNetworkBlocked("198.51.100.9"), true);
  await settings.unblockNetwork("198.51.100.9");
  assert.equal(await settings.isNetworkBlocked("198.51.100.9"), false);
  await settings.blockLogin("OptOut", { reason: "asked", by: "boss" });
  assert.equal(await settings.isLoginBlocked("optout"), true);
  await settings.unblockLogin("optout");
  assert.equal(await settings.isLoginBlocked("OPTOUT"), false);
});
