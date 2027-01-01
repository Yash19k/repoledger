const { test, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

// An unreachable database, and no GitHub App configured, unless a test sets one up.
process.env.PUBLIC_URL = "http://localhost:8600";
delete process.env.WORKER_FUNCTION; // background tasks run in this process
for (const k of ["GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY"]) {
  delete process.env[k];
}

const config = require("../src/config");
const db = require("../src/db");
const github = require("../src/github");

// Snapshot real db functions so each test can stub freely.
const realDb = { ...db };
const failingClient = {
  send: async () => {
    throw new Error("Simulated connection failure");
  },
};

beforeEach(() => {
  Object.assign(db, realDb);
  db.client = () => failingClient;
  for (const k of ["GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY"]) {
    config[k] = null;
  }
});

after(() => Object.assign(db, realDb));

async function withServer(fn) {
  const { createApp } = require("../server");
  const server = createApp().listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.close();
  }
}

/** Pretend the request carries a valid session for user 1 (@me). */
function signIn(repos = ["me/alpha"]) {
  db.getSessionUser = async () => ({ id: 1, login: "me", avatar_url: null });
  db.visibleReposForUser = async () => repos;
  return { cookie: "rl_session=test-token" };
}

// ---------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------

test("stats queries return [] when the database is offline", async () => {
  const d = "2026-01-01";
  assert.deepEqual(await db.getViews(["a/b"], d, d), []);
  assert.deepEqual(await db.getClones(["a/b"], d, d), []);
  assert.deepEqual(await db.getCommitActivity(["a/b"], d, d), []);
  assert.deepEqual(await db.getStarStats(["a/b"], d, d), []);
  assert.deepEqual(await db.getIssuePrStats(["a/b"], d, d), []);
  assert.deepEqual(await db.getReferrers(["a/b"]), []);
  assert.deepEqual(await db.getPopularPaths(["a/b"]), []);
  assert.deepEqual(await db.getContributors(["a/b"]), []);
  assert.deepEqual(await db.visibleReposForUser(1), []);
});

// ---------------------------------------------------------------------------
// GitHub App authentication
// ---------------------------------------------------------------------------

test("app JWT is RS256-signed with the app id as issuer", () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  config.GITHUB_APP_ID = "12345";
  config.GITHUB_APP_PRIVATE_KEY = privateKey.export({ type: "pkcs1", format: "pem" });

  const now = 1_800_000_000;
  const [header, payload, signature] = github.appJwt(now).split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(JSON.parse(Buffer.from(payload, "base64url")), { iat: now - 60, exp: now + 540, iss: "12345" });
  assert.ok(crypto.verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url")));
});

test("collector refuses to run without GitHub App credentials", async () => {
  const collector = require("../src/collector");
  await assert.rejects(collector.run(), /GitHub App is not configured/);
});

// ---------------------------------------------------------------------------
// Pages, headers, sign-in
// ---------------------------------------------------------------------------

test("landing page and public profile URLs serve the app with security headers", async () => {
  await withServer(async (base) => {
    const home = await fetch(base + "/");
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Sign in with GitHub/);
    assert.match(home.headers.get("content-security-policy"), /script-src 'self'/);
    assert.equal(home.headers.get("x-content-type-options"), "nosniff");

    const profile = await fetch(base + "/u/octocat");
    assert.equal(profile.status, 200);
    assert.match(await profile.text(), /RepoLedger/);

    assert.equal((await fetch(base + "/vendor/plotly.min.js")).status, 200);
  });
});

test("the how-it-works and deploy pages have clean URLs and revalidate", async () => {
  await withServer(async (base) => {
    for (const [url, text] of [
      ["/how-it-works", /What happens between GitHub and your dashboard/],
      ["/how-it-works/", /What happens between GitHub and your dashboard/],
      ["/deploy", /Deploy RepoLedger on AWS/],
      ["/deploy/", /Deploy RepoLedger on AWS/],
    ]) {
      const res = await fetch(base + url);
      assert.equal(res.status, 200, url);
      assert.match(res.headers.get("content-type"), /text\/html/);
      assert.equal(res.headers.get("cache-control"), "no-cache");
      assert.match(res.headers.get("content-security-policy"), /script-src 'self'/);
      assert.match(await res.text(), text);
    }
    assert.equal((await fetch(base + "/how-it-works/extra")).status, 404);
  });
});

test("pages only load scripts from files, as the Content-Security-Policy requires", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const dir = path.join(__dirname, "..", "public");
  const pages = fs.readdirSync(dir).filter((f) => f.endsWith(".html"));
  assert.ok(pages.length >= 3);
  for (const page of pages) {
    const html = fs.readFileSync(path.join(dir, page), "utf8");
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/i, `${page} has an inline script`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=\s*["']/i, `${page} has an inline event handler`);
    for (const [, src] of html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) {
      assert.ok(src.startsWith("/"), `${page} loads a script from another origin: ${src}`);
    }
    // Every public page links to both guides (the admin console is internal).
    if (page === "admin.html") continue;
    assert.match(html, /href="\/how-it-works"/, `${page} doesn't link to /how-it-works`);
    assert.match(html, /href="\/deploy"/, `${page} doesn't link to /deploy`);
  }
});

test("owner endpoints require sign-in", async () => {
  db.getSessionUser = async () => null;
  await withServer(async (base) => {
    assert.equal((await fetch(base + "/api/me")).status, 401);
    assert.equal((await fetch(base + "/api/repos")).status, 401);
    assert.equal((await fetch(base + "/api/data?start=2026-01-01&end=2026-01-31")).status, 401);
  });
});

test("sign-in redirects to GitHub with a state cookie", async () => {
  Object.assign(config, {
    GITHUB_APP_ID: "1",
    GITHUB_APP_SLUG: "repoledger",
    GITHUB_APP_CLIENT_ID: "Iv1.test",
    GITHUB_APP_CLIENT_SECRET: "secret",
    GITHUB_APP_PRIVATE_KEY: "unused",
  });
  await withServer(async (base) => {
    const res = await fetch(base + "/auth/login", { redirect: "manual" });
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get("location"));
    assert.equal(loc.origin + loc.pathname, "https://github.com/login/oauth/authorize");
    assert.equal(loc.searchParams.get("client_id"), "Iv1.test");
    assert.equal(loc.searchParams.get("redirect_uri"), "http://localhost:8600/auth/callback");
    const cookie = res.headers.get("set-cookie");
    assert.match(cookie, /rl_oauth_state=[a-f0-9]{32}/);
    assert.match(cookie, /HttpOnly/);
    assert.equal(loc.searchParams.get("state"), cookie.match(/rl_oauth_state=([a-f0-9]+)/)[1]);
  });
});

test("sign-in callback rejects a mismatched state", async () => {
  await withServer(async (base) => {
    const res = await fetch(base + "/auth/callback?code=abc&state=evil", {
      redirect: "manual",
      headers: { cookie: "rl_oauth_state=expected" },
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/?error=state");
  });
});

test("sign-in without a configured app explains itself", async () => {
  await withServer(async (base) => {
    const res = await fetch(base + "/auth/login", { redirect: "manual" });
    assert.equal(res.headers.get("location"), "/?error=not_configured");
  });
});

// ---------------------------------------------------------------------------
// Access control
// ---------------------------------------------------------------------------

test("owners only ever get data for their own repositories", async () => {
  const headers = signIn(["me/alpha", "me/beta"]);
  const seen = [];
  db.getViews = async (repos) => (seen.push(repos), []);
  await withServer(async (base) => {
    await fetch(base + "/api/data?start=2026-01-01&end=2026-01-31&repo=someone/else&repo=me/beta", { headers });
    await fetch(base + "/api/data?start=2026-01-01&end=2026-01-31", { headers });
  });
  assert.deepEqual(seen, [["me/beta"], ["me/alpha", "me/beta"]]);
});

test("public lookups never return traffic", async () => {
  db.profileRepos = async () => [{ repo: "octocat/hello" }];
  let trafficQueried = false;
  db.getViews = db.getClones = db.getReferrers = async () => ((trafficQueried = true), []);
  await withServer(async (base) => {
    const res = await fetch(base + "/api/public/octocat/data?start=2026-01-01&end=2026-01-31");
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(await res.json()).sort(), ["commits", "contributors", "issues", "stars"]);
  });
  assert.equal(trafficQueried, false);
});

test("public lookups are limited to the profile's own repositories", async () => {
  db.profileRepos = async () => [{ repo: "octocat/hello" }];
  const seen = [];
  db.getStarStats = async (repos) => (seen.push(repos), []);
  await withServer(async (base) => {
    await fetch(base + "/api/public/octocat/data?start=2026-01-01&end=2026-01-31&repo=me/private-thing");
  });
  assert.deepEqual(seen, [[]]);
});

test("a first-time public lookup starts a refresh", async () => {
  const lookup = require("../src/public-lookup");
  const realStart = lookup.start;
  const started = [];
  lookup.start = (login) => (started.push(login), true);
  db.getProfile = async () => null;
  try {
    await withServer(async (base) => {
      await fetch(base + "/api/public/octocat");
    });
  } finally {
    lookup.start = realStart;
  }
  assert.deepEqual(started, ["octocat"]);
});

test("invalid usernames are rejected", async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(base + "/api/public/-bad--name-")).status, 400);
    assert.equal((await fetch(base + "/api/public/a_b/data?start=2026-01-01&end=2026-01-02")).status, 400);
  });
});

test("state-changing requests from other sites are blocked", async () => {
  const headers = signIn();
  await withServer(async (base) => {
    const evil = await fetch(base + "/api/account/delete", { method: "POST", headers: { ...headers, origin: "https://evil.example" } });
    assert.equal(evil.status, 403);
    const noOrigin = await fetch(base + "/auth/logout", { method: "POST", headers });
    assert.equal(noOrigin.status, 403);
  });
});

test("an offline database is reported, not treated as signed out", async () => {
  await withServer(async (base) => {
    const res = await fetch(base + "/api/me", { headers: { cookie: "rl_session=whatever" } });
    assert.equal(res.status, 503);
  });
});

// ---------------------------------------------------------------------------
// Input validation and data accuracy
// ---------------------------------------------------------------------------

test("impossible dates are rejected and reversed ranges are swapped", async () => {
  const headers = signIn();
  const seen = [];
  db.getViews = async (repos, start, end) => (seen.push([start, end]), []);
  await withServer(async (base) => {
    assert.equal((await fetch(base + "/api/data?start=2026-13-45&end=2026-01-31", { headers })).status, 400);
    assert.equal((await fetch(base + "/api/data?start=2026-02-30&end=2026-03-01", { headers })).status, 400);
    assert.equal((await fetch(base + "/api/data?start=2026-03-01&end=2026-01-01", { headers })).status, 200);
  });
  assert.deepEqual(seen, [["2026-01-01", "2026-03-01"]]);
});

test("a malformed request body is a 400, not a server error", async () => {
  await withServer(async (base) => {
    const res = await fetch(base + "/auth/logout", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:8600" },
      body: "{not json",
    });
    assert.equal(res.status, 400);
  });
});

test("a malformed URL or an unsupported body encoding is the client's error, not a server error", async () => {
  const metrics = require("../src/metrics");
  const realRecord = metrics.recordError;
  const recorded = [];
  metrics.recordError = async (...args) => recorded.push(args);
  try {
    await withServer(async (base) => {
      const badUrl = await fetch(base + "/api/public/%E0");
      assert.equal(badUrl.status, 400);
      assert.deepEqual(await badUrl.json(), { error: "Invalid URL." });

      const post = (headers) =>
        fetch(base + "/auth/logout", { method: "POST", headers: { origin: "http://localhost:8600", "content-type": "application/json", ...headers }, body: "{}" });
      assert.equal((await post({ "content-type": "application/json; charset=latin1" })).status, 415);
      assert.equal((await post({ "content-encoding": "nope" })).status, 415);
      assert.deepEqual(recorded, [], "client mistakes stay out of the admin console's Errors page");
    });
  } finally {
    metrics.recordError = realRecord;
  }
});

test("a GitHub error that reaches the error handler is still a server error", async () => {
  const realLog = console.error;
  console.error = () => {};
  try {
    signIn();
    db.installationsForUser = async () => {
      throw new github.GithubError(404, "Not Found", "https://api.github.com/x");
    };
    await withServer(async (base) => {
      assert.equal((await fetch(base + "/api/me", { headers: { cookie: "rl_session=x" } })).status, 500);
    });
  } finally {
    console.error = realLog;
  }
});

test("issue counts don't include pull requests", async () => {
  const { collectRepo } = require("../src/collect-repo");
  const counts = { "pulls?state=open": 3, "pulls?state=closed": 10, "issues?state=closed": 25 };
  const gh = {
    json: async () => null,
    paginate: async () => [],
    totalCount: async (path) => counts[Object.keys(counts).find((k) => path.endsWith(k))],
  };
  let saved = null;
  db.hasStarHistory = async () => true;
  db.upsertStarStats = async () => {};
  db.upsertIssuePrStats = async (...args) => (saved = args.slice(2));
  await collectRepo(gh, { full_name: "me/alpha", stargazers_count: 0, open_issues_count: 8 });
  // open: 8 - 3 PRs = 5 issues; closed: 25 - 10 PRs = 15 issues; PRs: 3 open, 10 closed
  assert.deepEqual(saved, [5, 15, 3, 10]);
});

test("commits by several deleted accounts are added up under 'unknown'", async () => {
  const { collectRepo } = require("../src/collect-repo");
  // GitHub reports a deleted account as a null author, one entry per account, fewest commits first.
  const contributors = [
    { author: null, total: 3 },
    { author: { login: "me" }, total: 10 },
    { author: null, total: 40 },
  ];
  const gh = {
    json: async (path) => (path.endsWith("/stats/contributors") ? contributors : null),
    paginate: async () => [],
    totalCount: async () => 0,
  };
  let saved = null;
  db.upsertContributors = async (_repo, rows) => (saved = rows);
  db.upsertStarStats = async () => {};
  db.upsertIssuePrStats = async () => {};
  await collectRepo(gh, { full_name: "me/alpha", stargazers_count: 0, open_issues_count: 0 });
  assert.deepEqual(saved, [
    { author: "unknown", total: 43 },
    { author: "me", total: 10 },
  ]);
});

// ---------------------------------------------------------------------------
// QA regressions (2026-11 hardening pass)
// ---------------------------------------------------------------------------

test("large repository selections return every selected repository", async () => {
  const all = Array.from({ length: 30 }, (_, i) => `me/r${String(i).padStart(2, "0")}`);
  const headers = signIn(all);
  const seen = [];
  db.getViews = async (repos) => (seen.push(repos), []);
  const pick = all.slice(0, 25);
  await withServer(async (base) => {
    const qs = new URLSearchParams({ start: "2026-01-01", end: "2026-01-31" });
    pick.forEach((r) => qs.append("repo", r));
    assert.equal((await fetch(`${base}/api/data?${qs}`, { headers })).status, 200);
  });
  assert.deepEqual(seen, [pick]);
});

test("rate limits key IPv6 clients by network, not by single address", () => {
  const { clientKey } = require("../server");
  assert.equal(clientKey("203.0.113.9"), "203.0.113.9");
  assert.equal(clientKey("::ffff:203.0.113.9"), "203.0.113.9");
  // Rotating the low bits of an address (anything inside one /56) must not give a fresh limit.
  assert.equal(clientKey("2001:db8:1:200::1"), clientKey("2001:db8:1:2ff:ffff:ffff:ffff:ffff"));
  assert.equal(clientKey("2001:db8:1:2aa:1:2:3:4"), clientKey("2001:0db8:0001:0200::"));
  assert.notEqual(clientKey("2001:db8:1:200::1"), clientKey("2001:db8:1:300::1"));
  assert.equal(clientKey("::1"), "0:0:0:0::/56");
});

test("the public lookup budget refills when GitHub's window resets", () => {
  const now = Date.now();
  github.resetPublicRate({ remaining: 10, limit: 5000, reset: Math.floor(now / 1000) + 60 });
  assert.equal(github.publicRateRemaining(now), 10);
  // Before the fix this stayed at 10 forever, blocking every lookup until a restart.
  assert.equal(github.publicRateRemaining(now + 61 * 1000), 5000);
  github.resetPublicRate();
});

test("without a token the lookup reserve scales down to GitHub's 60-request limit", () => {
  const lookup = require("../src/public-lookup");
  github.resetPublicRate({ remaining: 50, limit: 60, reset: Math.floor(Date.now() / 1000) + 600 });
  assert.equal(lookup.budgetLow(), false); // the old fixed 300 reserve blocked every anonymous lookup
  github.resetPublicRate({ remaining: 5, limit: 60, reset: Math.floor(Date.now() / 1000) + 600 });
  assert.equal(lookup.budgetLow(), true);
  github.resetPublicRate();
});

test("a lookup stops when the shared GitHub budget runs low", async () => {
  const lookup = require("../src/public-lookup");
  const realPublicClient = github.publicClient;
  const reset = Math.floor(Date.now() / 1000) + 3600;
  github.resetPublicRate({ remaining: 5000, limit: 5000, reset });
  const spend = () => github.resetPublicRate({ remaining: github.publicRateRemaining() - 400, limit: 5000, reset });
  let repoCalls = 0;
  github.publicClient = () => ({
    json: async (p) => {
      if (p === "/users/bigacct") return { id: 9, login: "bigacct", name: null, avatar_url: null, html_url: "", type: "User", public_repos: 60 };
      repoCalls++;
      spend();
      return null;
    },
    paginate: async (p) =>
      p.includes("/repos?") ? Array.from({ length: 60 }, (_, i) => ({ full_name: `bigacct/r${i}`, stargazers_count: 0 })) : [],
    totalCount: async () => 0,
  });
  let finished = null;
  Object.assign(db, {
    setJobTotal: async () => {},
    addJobDone: async () => {},
    finishJob: async (login, state, message) => (finished = { login, state, message }),
    replaceProfile: async () => [],
    purgeRepos: async () => {},
    upsertStarStats: async () => {},
    upsertIssuePrStats: async () => {},
    hasStarHistory: async () => true,
    markProfileFetched: async () => assert.fail("a lookup that ran out of budget must not be marked complete"),
  });
  try {
    await lookup.run("bigacct");
  } finally {
    github.publicClient = realPublicClient;
    github.resetPublicRate();
  }
  assert.equal(finished.state, "error");
  assert.match(finished.message, /rate limit/);
  assert.ok(repoCalls < 60, `stopped early (${repoCalls} stats calls for 60 repos)`);
});

test("a lookup that runs out of worker time stops and says so", async () => {
  const lookup = require("../src/public-lookup");
  const realPublicClient = github.publicClient;
  github.publicClient = () => ({
    json: async (p) => (p === "/users/slow" ? { id: 1, login: "slow", type: "User", public_repos: 9 } : null),
    paginate: async () => Array.from({ length: 9 }, (_, i) => ({ full_name: `slow/r${i}`, stargazers_count: 0 })),
    totalCount: async () => 0,
  });
  let finished = null;
  let collected = 0;
  Object.assign(db, {
    setJobTotal: async () => {},
    addJobDone: async () => collected++,
    finishJob: async (login, state, message) => (finished = { state, message }),
    replaceProfile: async () => [],
    upsertStarStats: async () => {},
    upsertIssuePrStats: async () => {},
    hasStarHistory: async () => true,
    markProfileFetched: async () => assert.fail("an unfinished lookup must not be marked complete"),
  });
  try {
    await lookup.run("slow", { shouldStop: () => collected >= 2 });
  } finally {
    github.publicClient = realPublicClient;
  }
  assert.equal(finished.state, "error");
  assert.match(finished.message, /took too long/);
  assert.ok(collected < 9);
});

test("waiting for a free lookup slot doesn't use up the network's hourly allowance", async () => {
  const lookup = require("../src/public-lookup");
  const realStart = lookup.start;
  const started = [];
  lookup.start = (login) => (started.push(login), true);
  db.getProfile = async () => null;
  const realConcurrency = config.PUBLIC_LOOKUP_CONCURRENCY;
  try {
    await withServer(async (base) => {
      config.PUBLIC_LOOKUP_CONCURRENCY = 0; // every slot taken
      // More attempts than the hourly allowance (20 before this change, 30 now).
      for (let i = 0; i < (config.RATE_LIMIT_LOOKUPS_PER_HOUR || 20) + 5; i++) {
        const res = await fetch(`${base}/api/public/user${i}`);
        assert.equal(res.status, 503);
        assert.equal((await res.json()).status, "busy");
      }
      config.PUBLIC_LOOKUP_CONCURRENCY = realConcurrency; // a slot frees up
      assert.notEqual((await fetch(`${base}/api/public/finally`)).status, 429);
    });
  } finally {
    lookup.start = realStart;
    config.PUBLIC_LOOKUP_CONCURRENCY = realConcurrency;
  }
  assert.deepEqual(started, ["finally"]);
});

test("health and readiness endpoints", async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(base + "/healthz")).status, 200);
    assert.equal((await fetch(base + "/readyz")).status, 503); // the test database is offline
    db.ping = async () => {};
    const ready = await fetch(base + "/readyz");
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { ok: true, database: "up" });
  });
});

test("private API responses are never cached", async () => {
  const headers = signIn();
  db.installationsForUser = async () => [];
  await withServer(async (base) => {
    for (const p of ["/api/me", "/api/config", "/api/public/octocat/data?start=2026-01-01&end=2026-01-02"]) {
      assert.equal((await fetch(base + p, { headers })).headers.get("cache-control"), "no-store", p);
    }
  });
});

test("the charting library is served pre-compressed and cacheable", async () => {
  const http = require("node:http");
  const get = (url, headers) =>
    new Promise((resolve, reject) => {
      http
        .get(url, { headers }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, size: Buffer.concat(chunks).length }));
        })
        .on("error", reject);
    });
  await withServer(async (base) => {
    let br;
    for (let i = 0; i < 100; i++) {
      br = await get(base + "/vendor/plotly.min.js", { "accept-encoding": "gzip, br" });
      if (br.headers["content-encoding"] === "br") break;
      await new Promise((r) => setTimeout(r, 50)); // background compression still running
    }
    assert.equal(br.headers["content-encoding"], "br");
    assert.ok(br.size < 2_000_000, `compressed size ${br.size}`);
    assert.match(br.headers["cache-control"], /max-age=86400/);
    const plain = await get(base + "/vendor/plotly.min.js", {});
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.ok(plain.size > 4_000_000);
    const again = await get(base + "/vendor/plotly.min.js", { "if-none-match": br.headers.etag });
    assert.equal(again.status, 304);
    const page = await get(base + "/", { "accept-encoding": "gzip" });
    assert.equal(page.headers["content-encoding"], "gzip");
  });
});

test("'Collect now' can't be restarted in a loop", async () => {
  const headers = { ...signIn(), origin: "http://localhost:8600" };
  db.installationsForUser = async () => [{ id: 77, suspended: false, last_collected_at: null }];
  const collector = require("../src/collector");
  const real = collector.collectInstallationById;
  let kicks = 0;
  collector.collectInstallationById = async () => {
    kicks++;
    throw new Error("simulated failure"); // finishes at once, so the old code allowed an instant restart
  };
  try {
    await withServer(async (base) => {
      assert.equal((await fetch(base + "/api/collect", { method: "POST", headers })).status, 200);
      await new Promise((r) => setTimeout(r, 20));
      const again = await fetch(base + "/api/collect", { method: "POST", headers });
      assert.equal(again.status, 429);
      assert.ok(Number(again.headers.get("retry-after")) > 0);
    });
  } finally {
    collector.collectInstallationById = real;
  }
  assert.equal(kicks, 1);
});

test("signing in again ends the previous session", async () => {
  Object.assign(config, {
    GITHUB_APP_ID: "1",
    GITHUB_APP_SLUG: "repoledger",
    GITHUB_APP_CLIENT_ID: "Iv1.test",
    GITHUB_APP_CLIENT_SECRET: "secret",
    GITHUB_APP_PRIVATE_KEY: "unused",
  });
  const real = { exchange: github.exchangeOAuthCode, userClient: github.userClient, revoke: github.revokeUserToken };
  github.exchangeOAuthCode = async () => "user-token";
  github.userClient = () => ({ json: async () => ({ id: 1, login: "me", avatar_url: null }), paginate: async () => [] });
  github.revokeUserToken = async () => {};
  const deleted = [];
  Object.assign(db, {
    getUser: async () => null,
    upsertUser: async () => {},
    createSession: async () => {},
    deleteSession: async (hash) => deleted.push(hash),
    installationsForUser: async () => [],
  });
  try {
    await withServer(async (base) => {
      const res = await fetch(base + "/auth/callback?code=c&state=s", {
        redirect: "manual",
        headers: { cookie: "rl_oauth_state=s; rl_session=old-token" },
      });
      assert.equal(res.headers.get("location"), "/");
      assert.match(res.headers.get("set-cookie"), /rl_session=[A-Za-z0-9_-]{43}/);
    });
  } finally {
    Object.assign(github, { exchangeOAuthCode: real.exchange, userClient: real.userClient, revokeUserToken: real.revoke });
  }
  assert.deepEqual(deleted, [crypto.createHash("sha256").update("old-token").digest("hex")]);
});

test("deleting an account mid-collection removes everything that collection wrote", async () => {
  const collector = require("../src/collector");
  const realClient = github.installationClient;
  const calls = [];
  github.installationClient = () => ({
    paginate: async () => [
      { full_name: "me/alpha", stargazers_count: 0 },
      { full_name: "me/beta", stargazers_count: 0 },
    ],
    json: async () => {
      collector.cancel(42); // the owner clicks "Delete my data" while the first repo is being read
      return null;
    },
    totalCount: async () => 0,
  });
  Object.assign(db, {
    upsertInstallation: async () => calls.push("upsert"),
    replaceInstallationRepos: async () => [],
    upsertViews: async () => {},
    upsertClones: async () => {},
    upsertReferrers: async () => {},
    upsertPopularPaths: async () => {},
    upsertStarStats: async () => {},
    upsertIssuePrStats: async () => {},
    hasStarHistory: async () => true,
    markInstallationCollected: async () => calls.push("marked"),
    deleteInstallation: async (id) => (calls.push(`delete ${id}`), ["me/alpha", "me/beta"]),
    purgeRepos: async (repos) => calls.push(`purge ${[...repos].sort().join(",")}`),
  });
  try {
    await collector.syncInstallation({ id: 42, account: { id: 1, login: "me", type: "User" }, suspended_at: null });
  } finally {
    github.installationClient = realClient;
  }
  assert.deepEqual(calls, ["upsert", "delete 42", "purge me/alpha,me/beta"]);
});

test("collection runs several installations at once, within the limit", async () => {
  const { eachLimit } = require("../src/collector");
  let active = 0;
  let peak = 0;
  const done = [];
  await eachLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    done.push(n);
    active--;
  });
  assert.equal(peak, 3);
  assert.deepEqual(done.sort(), [1, 2, 3, 4, 5, 6, 7]);
});

test("the GitHub client never sends a token outside the API, and every request has a timeout", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts) => {
    seen.push({ url, signal: opts.signal });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const gh = github.client(async () => "secret-token");
    await assert.rejects(gh.request("https://evil.example/steal"), /non-GitHub URL/);
    await assert.rejects(gh.request("https://api.github.com.evil.example/x"), /non-GitHub URL/);
    await gh.json("/rate_limit");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://api.github.com/rate_limit");
  assert.ok(seen[0].signal instanceof AbortSignal);
});

test("startup flags a broken private key and a missing lookup token", () => {
  const { configWarnings } = require("../server");
  config.GITHUB_APP_PRIVATE_KEY = "not a key";
  const realToken = config.GITHUB_PUBLIC_TOKEN;
  config.GITHUB_PUBLIC_TOKEN = null;
  try {
    const w = configWarnings().join("\n");
    assert.match(w, /GITHUB_APP_PRIVATE_KEY/);
    assert.match(w, /GITHUB_PUBLIC_TOKEN/);
  } finally {
    config.GITHUB_PUBLIC_TOKEN = realToken;
  }
});

// ---------------------------------------------------------------------------
// AWS (Lambda) pieces
// ---------------------------------------------------------------------------

test("the Lambda adapter forwards requests faithfully and returns binary-safe responses", async () => {
  const http = require("node:http");
  const zlib = require("node:zlib");
  const { forward } = require("../lambda")._test;
  let seen = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
      res.setHeader("Set-Cookie", ["a=1; Path=/", "b=2; Path=/"]);
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Content-Type", "application/json");
      res.write(zlib.gzipSync(JSON.stringify({ ok: true }))); // chunked, compressed: must survive byte-for-byte
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const out = await forward(
      {
        rawPath: "/api/data",
        rawQueryString: "repo=a&repo=b",
        cookies: ["rl_session=t", "x=y"],
        headers: { "content-type": "application/json", "x-forwarded-for": "6.6.6.6", host: "abc.execute-api.ap-south-1.amazonaws.com" },
        body: Buffer.from('{"n":1}').toString("base64"),
        isBase64Encoded: true,
        requestContext: { http: { method: "POST", sourceIp: "203.0.113.9" } },
      },
      { port: server.address().port, agent: new http.Agent() }
    );
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, "/api/data?repo=a&repo=b");
    assert.equal(seen.headers.cookie, "rl_session=t; x=y");
    assert.equal(seen.headers["x-forwarded-for"], "203.0.113.9", "a client can't fake its address");
    assert.equal(seen.body, '{"n":1}');
    assert.equal(out.statusCode, 200);
    assert.deepEqual(out.cookies, ["a=1; Path=/", "b=2; Path=/"]);
    assert.equal(out.headers["transfer-encoding"], undefined);
    assert.equal(out.isBase64Encoded, true);
    assert.deepEqual(JSON.parse(zlib.gunzipSync(Buffer.from(out.body, "base64"))), { ok: true });
  } finally {
    server.close();
  }
});

test("rate limits are shared through the database when it's reachable", async () => {
  const counts = new Map();
  db.hitRateLimit = async (bucket, key, windowMs) => {
    const k = `${bucket}|${key}`;
    counts.set(k, (counts.get(k) || 0) + 1);
    return { count: counts.get(k), resetMs: Date.now() + windowMs };
  };
  const realLimit = config.RATE_LIMIT_API_PER_MIN;
  config.RATE_LIMIT_API_PER_MIN = 2;
  try {
    await withServer(async (base) => {
      assert.equal((await fetch(base + "/api/config")).status, 200);
      assert.equal((await fetch(base + "/api/config")).status, 200);
      const third = await fetch(base + "/api/config");
      assert.equal(third.status, 429);
      assert.ok(Number(third.headers.get("retry-after")) > 0);
    });
  } finally {
    config.RATE_LIMIT_API_PER_MIN = realLimit;
  }
  assert.ok([...counts.keys()].every((k) => k.startsWith("api|")));
});

test("a collection that runs out of worker time hands the rest to a new run", async () => {
  const collector = require("../src/collector");
  const realClient = github.installationClient;
  const repos = ["me/c", "me/a", "me/b"].map((full_name) => ({ full_name, stargazers_count: 0 }));
  github.installationClient = () => ({ paginate: async () => repos, json: async () => null, totalCount: async () => 0 });
  const collected = [];
  let marked = false;
  Object.assign(db, {
    upsertInstallation: async () => {},
    replaceInstallationRepos: async () => [],
    upsertViews: async () => {},
    upsertClones: async () => {},
    upsertReferrers: async () => {},
    upsertPopularPaths: async () => {},
    upsertStarStats: async (repo) => collected.push(repo),
    upsertIssuePrStats: async () => {},
    hasStarHistory: async () => true,
    isCancelled: async () => false,
    markInstallationCollected: async () => (marked = true),
  });
  const inst = { id: 5, account: { id: 1, login: "me", type: "User" }, suspended_at: null };
  try {
    const first = await collector.syncInstallation(inst, { shouldStop: () => collected.length >= 1 });
    assert.deepEqual(first, { resumeFrom: 1 });
    assert.equal(marked, false, "not finished, so not marked collected");
    const second = await collector.syncInstallation(inst, { from: first.resumeFrom });
    assert.deepEqual(second, { repos: 3 });
    assert.equal(marked, true);
  } finally {
    github.installationClient = realClient;
  }
  assert.deepEqual(collected, ["me/a", "me/b", "me/c"], "each repo once, in a stable order");
});

test("worker tasks: collect resumes in a new task and clears 'collecting' only when done", async () => {
  const tasks = require("../src/tasks");
  const collector = require("../src/collector");
  const real = collector.collectInstallationById;
  const runs = [];
  const cleared = [];
  db.clearCollecting = async (id) => cleared.push(id);
  collector.collectInstallationById = async (id, { from }) => {
    runs.push(from);
    return from === 0 ? { resumeFrom: 4 } : {};
  };
  try {
    await tasks.run({ type: "collect", installationId: 7 });
    assert.deepEqual(cleared, [], "still collecting: the rest runs next");
    for (let i = 0; i < 50 && runs.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 50 && !cleared.length; i++) await new Promise((r) => setTimeout(r, 5));
  } finally {
    collector.collectInstallationById = real;
  }
  assert.deepEqual(runs, [0, 4]);
  assert.deepEqual(cleared, [7]);
  await assert.rejects(tasks.run({ type: "nope" }), /Unknown task/);
});

// ---------------------------------------------------------------------------
// Admin console and analytics
// ---------------------------------------------------------------------------

test("the admin API is a 404 for visitors and regular users, and only owners and granted roles get in", async () => {
  const realIds = config.ADMIN_USER_IDS;
  config.ADMIN_USER_IDS = ["42"];
  try {
    await withServer(async (base) => {
      assert.equal((await fetch(base + "/api/admin/me")).status, 404, "signed out");
      db.getSessionUser = async () => ({ id: 1, login: "me", role: null });
      assert.equal((await fetch(base + "/api/admin/me", { headers: { cookie: "rl_session=x" } })).status, 404, "regular user");
      db.getSessionUser = async () => ({ id: 1, login: "me", role: "superuser" });
      assert.equal((await fetch(base + "/api/admin/me", { headers: { cookie: "rl_session=x" } })).status, 404, "unknown role");
      db.getSessionUser = async () => ({ id: 42, login: "boss", role: null });
      const me = await (await fetch(base + "/api/admin/me", { headers: { cookie: "rl_session=x" } })).json();
      assert.equal(me.role, "owner");
      assert.equal(me.can_write, true);
      db.getSessionUser = async () => ({ id: 7, login: "watcher", role: "viewer" });
      const v = await (await fetch(base + "/api/admin/me", { headers: { cookie: "rl_session=x" } })).json();
      assert.equal(v.role, "viewer");
      assert.equal(v.can_write, false);
    });
  } finally {
    config.ADMIN_USER_IDS = realIds;
  }
});

test("admin changes need a writer role and a same-site request", async () => {
  const post = (base, origin, body) =>
    fetch(base + "/api/admin/jobs/run", { method: "POST", headers: { cookie: "rl_session=x", origin, "content-type": "application/json" }, body: JSON.stringify(body) });
  await withServer(async (base) => {
    db.getSessionUser = async () => ({ id: 7, login: "watcher", role: "viewer" });
    assert.equal((await post(base, "http://localhost:8600", { type: "maintenance" })).status, 403, "viewers are read-only");
    db.getSessionUser = async () => ({ id: 8, login: "helper", role: "admin" });
    assert.equal((await post(base, "https://evil.example", { type: "maintenance" })).status, 403, "cross-site");
    assert.equal((await post(base, "http://localhost:8600", { type: "rm -rf" })).status, 400, "unknown job");
  });
});

test("only owners change roles, and owners can't be blocked or deleted from the console", async () => {
  const realIds = config.ADMIN_USER_IDS;
  config.ADMIN_USER_IDS = ["42"];
  const post = (base, path, body) =>
    fetch(base + path, { method: "POST", headers: { cookie: "rl_session=x", origin: "http://localhost:8600", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    await withServer(async (base) => {
      db.getUser = async (id) => ({ id, login: id === 42 ? "boss" : "someone" });
      db.getSessionUser = async () => ({ id: 8, login: "helper", role: "admin" });
      assert.equal((await post(base, "/api/admin/users/5/role", { role: "admin" })).status, 403, "admins can't grant roles");
      assert.equal((await post(base, "/api/admin/users/42/block", {})).status, 400, "owners can't be blocked");
      assert.equal((await post(base, "/api/admin/users/42/delete", { confirm: "boss" })).status, 400, "owners can't be deleted");
      assert.equal((await post(base, "/api/admin/users/5/delete", { confirm: "wrong" })).status, 400, "deleting needs the username typed");
    });
  } finally {
    config.ADMIN_USER_IDS = realIds;
  }
});

test("the visit beacon answers 204 and ignores bots and malformed input", async () => {
  const metrics = require("../src/metrics");
  const chrome = "Mozilla/5.0 Chrome/120";
  assert.equal(await metrics.beacon({ vid: "a".repeat(32), event: "view", page: "landing" }, { userAgent: "Googlebot/2.1" }), false);
  assert.equal(await metrics.beacon({ vid: "not-hex", event: "view", page: "landing" }, { userAgent: chrome }), false);
  assert.equal(await metrics.beacon({ vid: "a".repeat(32), event: "view", page: "/etc/passwd" }, { userAgent: chrome }), false);
  await withServer(async (base) => {
    const res = await fetch(base + "/api/beacon", {
      method: "POST",
      headers: { origin: "http://localhost:8600", "content-type": "application/json" },
      body: JSON.stringify({ vid: "b".repeat(32), event: "view", page: "landing" }),
    });
    assert.equal(res.status, 204, "a database outage never shows up as a beacon error");
  });
});

test("public config carries the announcement and feature flags (defaults when the database is down)", async () => {
  await withServer(async (base) => {
    const c = await (await fetch(base + "/api/config")).json();
    assert.equal(c.announcement, null);
    assert.equal(c.maintenance, false);
    assert.equal(c.lookups, true);
  });
});

test("analytics helpers: latency percentiles, time zones and referrer hosts", () => {
  const metrics = require("../src/metrics");
  const { percentile, localParts, minusDays } = metrics._test;
  assert.equal(percentile({ b0: 90, b1: 5, b2: 5, b3: 0, b4: 0, b5: 0, b6: 0 }, 0.5), 50);
  assert.equal(percentile({ b0: 90, b1: 4, b2: 6, b3: 0, b4: 0, b5: 0, b6: 0 }, 0.95), 250);
  assert.equal(percentile({ b0: 0, b1: 0, b2: 0, b3: 0, b4: 0, b5: 0, b6: 0 }, 0.95), null);
  assert.deepEqual(localParts(Date.parse("2026-03-01T20:30:00Z"), "Asia/Kolkata"), { date: "2026-03-02", hour: 2, weekday: 0 });
  assert.equal(minusDays("2026-03-01", 1), "2026-02-28");
  assert.equal(metrics.cleanHost("https://www.news.ycombinator.com/item?id=1"), "news.ycombinator.com");
  assert.equal(metrics.cleanHost("javascript:alert(1)"), null);
});

test("analytics counts sign-ups on the viewer's local day, not the UTC day", async (t) => {
  const metrics = require("../src/metrics");
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-10T12:00:00Z") });
  db.client = () => ({ send: async () => ({ Items: [] }) });
  // In India (UTC+5:30) both of these are just after midnight, while it's still the day before in UTC.
  const users = [{ created_at: "2026-03-03T18:40:00Z" }, { created_at: "2026-03-09T18:40:00Z" }]; // 4 and 10 March, 00:10
  const a = await metrics.analytics("7d", "Asia/Kolkata", { users });
  assert.deepEqual(
    a.series.map((d) => [d.t, d.total_users]),
    [["2026-03-04", 1], ["2026-03-05", 1], ["2026-03-06", 1], ["2026-03-07", 1], ["2026-03-08", 1], ["2026-03-09", 1], ["2026-03-10", 2]]
  );
  assert.equal(a.users.new_in_range, 2);

  const hourly = await metrics.analytics("24h", "Asia/Kolkata", { users });
  assert.equal(hourly.series.find((h) => h.t === "2026-03-09T17:00:00.000Z").total_users, 1);
  assert.equal(hourly.series.find((h) => h.t === "2026-03-09T18:00:00.000Z").total_users, 2);
  assert.equal(hourly.users.new_in_range, 1);
});

test("blocking a network accepts addresses only, and IPv6 blocks the /56 like the rate limits", () => {
  const { networkKey } = require("../src/admin");
  const { clientKey } = require("../server");
  assert.equal(networkKey("203.0.113.7", clientKey), "203.0.113.7");
  assert.equal(networkKey("2001:db8:aaaa:bb01::1", clientKey), "2001:db8:aaaa:bb00::/56");
  assert.equal(networkKey("example.com", clientKey), null);
  assert.equal(networkKey("", clientKey), null);
});

test("/api/me says whether to show the Admin console link", async () => {
  const realIds = config.ADMIN_USER_IDS;
  config.ADMIN_USER_IDS = ["1"];
  db.installationsForUser = async () => [];
  try {
    await withServer(async (base) => {
      signIn([]);
      assert.equal((await (await fetch(base + "/api/me", { headers: { cookie: "rl_session=x" } })).json()).admin, true);
      config.ADMIN_USER_IDS = ["2"];
      assert.equal((await (await fetch(base + "/api/me", { headers: { cookie: "rl_session=x" } })).json()).admin, false);
    });
  } finally {
    config.ADMIN_USER_IDS = realIds;
  }
});
