/**
 * Admin console API: /api/admin/*
 *
 * Roles: "owner" (GitHub user ids in ADMIN_USER_IDS, can't be changed from the console), "admin" (every action)
 * and "viewer" (read-only), the last two granted by an owner. Everyone else, signed in or not, gets a 404, so the
 * console's existence isn't advertised. Every change is written to the audit log.
 */

const net = require("net");
const express = require("express");
const config = require("./config");
const db = require("./db");
const github = require("./github");
const lookup = require("./public-lookup");
const tasks = require("./tasks");
const metrics = require("./metrics");
const settings = require("./settings");
const store = require("./admin-store");
const ua = require("./ua");

const STARTED_AT = new Date().toISOString();
const ROLES = new Set(["admin", "viewer"]);
const JOB_TYPES = new Set(["collect-all", "maintenance"]);

function roleOf(user) {
  if (!user) return null;
  if (config.ADMIN_USER_IDS.includes(String(user.id))) return "owner";
  return ROLES.has(user.role) ? user.role : null;
}

const can = {
  read: (r) => r === "owner" || r === "admin" || r === "viewer",
  write: (r) => r === "owner" || r === "admin",
  owner: (r) => r === "owner",
};

/**
 * deps (from server.js): ah, loadSession, sameOrigin, clientKey, kickCollection, isCollecting, deleteAccount
 */
function createAdminRouter(deps) {
  const { ah, loadSession, sameOrigin, clientKey, kickCollection, isCollecting, deleteAccount } = deps;
  const r = express.Router();

  const notFound = (res) => res.status(404).json({ error: "Not found." });

  r.use(loadSession, (req, res, next) => {
    req.adminRole = roleOf(req.user);
    if (!can.read(req.adminRole)) return notFound(res);
    next();
  });

  // Changes: same-site only, and not for viewers.
  const write = [
    sameOrigin,
    (req, res, next) => (can.write(req.adminRole) ? next() : res.status(403).json({ error: "Your role is read-only." })),
  ];
  const ownerOnly = (req, res, next) => (can.owner(req.adminRole) ? next() : res.status(403).json({ error: "Only an owner can do this." }));

  const audit = (req, action, target, detail) =>
    store.audit({ actor: req.user, action, target, detail, network: clientKey(req.ip), device: ua.describe(req.headers["user-agent"]) });

  const intParam = (v) => (/^\d{1,15}$/.test(String(v)) ? Number(v) : null);

  // ---- who am I ----

  r.get("/me", (req, res) =>
    res.json({
      user: { id: req.user.id, login: req.user.login, avatar_url: req.user.avatar_url },
      role: req.adminRole,
      can_write: can.write(req.adminRole),
      is_owner: can.owner(req.adminRole),
    })
  );

  // ---- overview ----

  r.get(
    "/overview",
    ah(async (req, res) => {
      const [counts, ping, live, a, tasksRecent, errors, auditRecent, s] = await Promise.all([
        store.counts(),
        store.pingMs().catch(() => null),
        metrics.live().catch(() => null),
        metrics.analytics("24h", req.query.tz).catch(() => null),
        metrics.listTasks(2, 8).catch(() => []),
        metrics.listErrors(1, 200).catch(() => []),
        store.auditLog({ months: 1, limit: 8 }).catch(() => []),
        settings.get(),
      ]);
      const lastCollectAll = (await metrics.listTasks(2, 300).catch(() => [])).find((t) => t.type === "collect-all") || null;
      res.json({
        counts,
        live: live && { online: live.online, today: live.today },
        last24h: a && { totals: a.totals, previous: a.previous, series: a.series },
        health: {
          database_ms: ping,
          github_public: { remaining: finiteOrNull(github.publicRateRemaining()), limit: github.publicRateLimit(), token: !!config.GITHUB_PUBLIC_TOKEN },
          app_configured: github.isAppConfigured(),
          last_collect_all: lastCollectAll,
          errors_24h: errors.length,
          warnings: deps.configWarnings(),
          maintenance: s.maintenance,
        },
        recent: { tasks: tasksRecent, errors: errors.slice(0, 5), audit: auditRecent },
      });
    })
  );

  // ---- analytics ----

  r.get(
    "/analytics",
    ah(async (req, res) => {
      const users = await store.listUsers().catch(() => []);
      res.json(await metrics.analytics(String(req.query.range || "7d"), String(req.query.tz || "UTC"), { users }));
    })
  );

  r.get(
    "/analytics/live",
    ah(async (req, res) => {
      const [live, jobs, installs] = await Promise.all([metrics.live(), store.runningJobs().catch(() => []), store.listInstallations().catch(() => [])]);
      res.json({ ...live, lookups_running: jobs, collecting: installs.filter(isCollecting).map((i) => ({ id: i.id, account_login: i.account_login, since: i.collecting_since })) });
    })
  );

  // ---- users ----

  r.get(
    "/users",
    ah(async (req, res) => {
      const users = await store.listUsers();
      for (const u of users) u.admin_role = roleOf(u);
      res.json({ users });
    })
  );

  r.get(
    "/users/:id",
    ah(async (req, res) => {
      const id = intParam(req.params.id);
      const detail = id && (await store.getUserDetail(id));
      if (!detail) return res.status(404).json({ error: "No such user." });
      detail.user.admin_role = roleOf(detail.user);
      for (const inst of detail.installations) {
        inst.collecting = isCollecting(inst);
        inst.manage_url = github.manageUrl(inst.id);
      }
      const current = req.sessionHash;
      for (const s of detail.sessions) s.current = s.id === current;
      const log = await store.auditLog({ months: 12, limit: 2000 }).catch(() => []);
      detail.audit = log.filter((e) => e.target === `user:${id}` || e.actor_id === id).slice(0, 50);
      res.json(detail);
    })
  );

  const userAction = (fn) =>
    ah(async (req, res) => {
      const id = intParam(req.params.id);
      const u = id && (await db.getUser(id));
      if (!u) return res.status(404).json({ error: "No such user." });
      await fn(req, res, u);
    });

  r.post(
    "/users/:id/sessions/revoke",
    write,
    userAction(async (req, res, u) => {
      const session = typeof req.body.session === "string" && /^[a-f0-9]{64}$/.test(req.body.session) ? req.body.session : null;
      const n = await store.revokeSessions(u.id, session);
      await audit(req, session ? "user.session.revoke" : "user.sessions.revoke_all", `user:${u.id}`, `@${u.login}: ${n} session(s) ended`);
      res.json({ ok: true, revoked: n });
    })
  );

  r.post(
    "/users/:id/block",
    write,
    userAction(async (req, res, u) => {
      if (u.id === req.user.id) return res.status(400).json({ error: "You can't block yourself." });
      if (roleOf(u) === "owner") return res.status(400).json({ error: "Owners can't be blocked from the console." });
      const reason = String(req.body.reason || "").trim().slice(0, 200) || null;
      await store.setBlocked(u.id, true, { reason, by: req.user.login });
      await audit(req, "user.block", `user:${u.id}`, `@${u.login}${reason ? `: ${reason}` : ""}`);
      res.json({ ok: true });
    })
  );

  r.post(
    "/users/:id/unblock",
    write,
    userAction(async (req, res, u) => {
      await store.setBlocked(u.id, false);
      await audit(req, "user.unblock", `user:${u.id}`, `@${u.login}`);
      res.json({ ok: true });
    })
  );

  r.post(
    "/users/:id/role",
    write,
    ownerOnly,
    userAction(async (req, res, u) => {
      const role = req.body.role === null || req.body.role === "" ? null : String(req.body.role);
      if (role && !ROLES.has(role)) return res.status(400).json({ error: "Role must be admin, viewer or none." });
      if (roleOf(u) === "owner") return res.status(400).json({ error: "Owners are set with ADMIN_USER_IDS, not here." });
      await store.setRole(u.id, role);
      await audit(req, "user.role", `user:${u.id}`, `@${u.login}: ${role || "none"}`);
      res.json({ ok: true });
    })
  );

  r.post(
    "/users/:id/collect",
    write,
    userAction(async (req, res, u) => {
      const installs = (await db.installationsForUser(u.id)).filter((i) => !i.suspended);
      if (!installs.length) return res.status(400).json({ error: "This user has no active installation." });
      for (const inst of installs) await kickCollection(inst, "admin");
      await audit(req, "user.collect", `user:${u.id}`, `@${u.login}: ${installs.length} installation(s)`);
      res.json({ ok: true });
    })
  );

  r.post(
    "/users/:id/delete",
    write,
    userAction(async (req, res, u) => {
      if (String(req.body.confirm || "").toLowerCase() !== String(u.login).toLowerCase()) {
        return res.status(400).json({ error: "Type the username to confirm." });
      }
      if (u.id === req.user.id) return res.status(400).json({ error: "Delete your own account from the dashboard instead." });
      if (roleOf(u) === "owner") return res.status(400).json({ error: "Owners can't be deleted from the console." });
      const result = await deleteAccount(u.id);
      if (!result.ok) return res.status(502).json({ error: result.error });
      await audit(req, "user.delete", `user:${u.id}`, `@${u.login}: uninstalled and data deleted`);
      res.json({ ok: true });
    })
  );

  // ---- installations ----

  r.get(
    "/installations",
    ah(async (req, res) => {
      const rows = await store.listInstallations();
      for (const i of rows) {
        i.collecting = isCollecting(i);
        i.manage_url = github.manageUrl(i.id);
      }
      res.json({ installations: rows });
    })
  );

  r.get(
    "/installations/:id/repos",
    ah(async (req, res) => {
      const id = intParam(req.params.id);
      if (!id) return res.status(404).json({ error: "No such installation." });
      res.json({ repos: await store.installationRepos(id) });
    })
  );

  const instAction = (fn) =>
    ah(async (req, res) => {
      const id = intParam(req.params.id);
      const inst = id && (await db.getInstallation(id));
      if (!inst) return res.status(404).json({ error: "No such installation." });
      await fn(req, res, inst);
    });

  r.post(
    "/installations/:id/collect",
    write,
    instAction(async (req, res, inst) => {
      if (inst.suspended) return res.status(400).json({ error: "This installation is suspended on GitHub." });
      if (isCollecting(inst)) return res.status(409).json({ error: "A collection is already running." });
      await kickCollection(inst, "admin");
      await audit(req, "installation.collect", `installation:${inst.id}`, inst.account_login);
      res.json({ ok: true });
    })
  );

  r.post(
    "/installations/:id/reset",
    write,
    instAction(async (req, res, inst) => {
      await db.clearCollecting(inst.id);
      await audit(req, "installation.reset", `installation:${inst.id}`, `${inst.account_login}: cleared the "collecting" flag`);
      res.json({ ok: true });
    })
  );

  // ---- public lookups ----

  r.get(
    "/lookups",
    ah(async (req, res) => {
      const [profiles, running, blocked] = await Promise.all([store.listProfiles(), store.runningJobs(), settings.blockedLogins()]);
      res.json({
        profiles,
        running,
        blocked,
        limits: {
          concurrency: config.PUBLIC_LOOKUP_CONCURRENCY,
          max_profiles: config.PUBLIC_MAX_PROFILES,
          ttl_days: config.PUBLIC_PROFILE_TTL_DAYS,
          cache_hours: config.PUBLIC_CACHE_HOURS,
          per_network_per_hour: config.RATE_LIMIT_LOOKUPS_PER_HOUR,
        },
        github: { remaining: finiteOrNull(github.publicRateRemaining()), limit: github.publicRateLimit(), token: !!config.GITHUB_PUBLIC_TOKEN },
      });
    })
  );

  const loginAction = (fn) =>
    ah(async (req, res) => {
      const login = req.params.login;
      if (!lookup.isValidLogin(login)) return res.status(400).json({ error: "That isn't a valid GitHub username." });
      await fn(req, res, login);
    });

  r.post(
    "/lookups/:login/refresh",
    write,
    loginAction(async (req, res, login) => {
      if (await settings.isLoginBlocked(login)) return res.status(400).json({ error: "This username is blocked. Unblock it first." });
      await lookup.start(login, "admin");
      await audit(req, "lookup.refresh", `login:${login.toLowerCase()}`, null);
      res.json({ ok: true });
    })
  );

  r.post(
    "/lookups/:login/delete",
    write,
    loginAction(async (req, res, login) => {
      await db.purgeRepos(await db.deleteProfile(login));
      await audit(req, "lookup.delete", `login:${login.toLowerCase()}`, "cached lookup deleted");
      res.json({ ok: true });
    })
  );

  r.post(
    "/lookups/:login/block",
    write,
    loginAction(async (req, res, login) => {
      const reason = String(req.body.reason || "").trim().slice(0, 200) || null;
      await settings.blockLogin(login, { reason, by: req.user.login });
      await db.purgeRepos(await db.deleteProfile(login)).catch(() => {});
      await audit(req, "lookup.block", `login:${login.toLowerCase()}`, reason);
      res.json({ ok: true });
    })
  );

  r.post(
    "/lookups/:login/unblock",
    write,
    loginAction(async (req, res, login) => {
      await settings.unblockLogin(login);
      await audit(req, "lookup.unblock", `login:${login.toLowerCase()}`, null);
      res.json({ ok: true });
    })
  );

  // ---- background jobs ----

  r.get(
    "/jobs",
    ah(async (req, res) => {
      const daysBack = Math.min(30, Math.max(1, parseInt(req.query.days, 10) || 7));
      const [runs, installs, running] = await Promise.all([metrics.listTasks(daysBack, 500), store.listInstallations().catch(() => []), store.runningJobs().catch(() => [])]);
      res.json({
        runs,
        schedules: [
          { type: "collect-all", every: "6 hours", last: runs.find((t) => t.type === "collect-all") || null },
          { type: "maintenance", every: "1 hour", last: runs.find((t) => t.type === "maintenance") || null },
        ],
        active: {
          collecting: installs.filter(isCollecting).map((i) => ({ id: i.id, account_login: i.account_login, since: i.collecting_since })),
          lookups: running,
        },
        worker: config.WORKER_FUNCTION || null,
      });
    })
  );

  r.post(
    "/jobs/run",
    write,
    ah(async (req, res) => {
      const type = String(req.body.type || "");
      if (!JOB_TYPES.has(type)) return res.status(400).json({ error: "Unknown job." });
      await tasks.dispatch({ type, trigger: "admin" });
      await audit(req, "job.run", `job:${type}`, null);
      res.json({ ok: true });
    })
  );

  // ---- errors ----

  r.get(
    "/errors",
    ah(async (req, res) => {
      const daysBack = Math.min(30, Math.max(1, parseInt(req.query.days, 10) || 7));
      res.json({ errors: await metrics.listErrors(daysBack, 1000) });
    })
  );

  // ---- security ----

  r.get(
    "/security",
    ah(async (req, res) => {
      const [networks, a, log] = await Promise.all([settings.blockedNetworks(), metrics.analytics("7d", req.query.tz).catch(() => null), store.auditLog({ months: 3, limit: 1000 }).catch(() => [])]);
      const users = await store.listUsers().catch(() => []);
      const admins = users.filter((u) => roleOf(u)).map((u) => ({ id: u.id, login: u.login, avatar_url: u.avatar_url, role: roleOf(u), sessions: u.sessions, last_active_at: u.last_active_at }));
      res.json({
        your_network: clientKey(req.ip),
        networks,
        admins,
        blocked_users: users.filter((u) => u.blocked).map((u) => ({ id: u.id, login: u.login, reason: u.blocked_reason, at: u.blocked_at })),
        rate_limited: a ? a.series.map((s) => ({ t: s.t, n: s.rate_limited })) : [],
        signin_failures_7d: a ? a.totals.signin_fail : null,
        admin_actions_30d: log.filter((e) => Date.now() - Date.parse(e.at) < 30 * 86400 * 1000).length,
        checks: securityChecks(),
        limits: { api_per_min: config.RATE_LIMIT_API_PER_MIN, lookups_per_hour: config.RATE_LIMIT_LOOKUPS_PER_HOUR, sign_in_per_min: 30, session_days: config.SESSION_DAYS },
      });
    })
  );

  r.post(
    "/security/networks",
    write,
    ah(async (req, res) => {
      const raw = String(req.body.network || "").trim();
      const key = networkKey(raw, clientKey);
      if (!key) return res.status(400).json({ error: "Enter an IPv4 or IPv6 address." });
      if (key === clientKey(req.ip)) return res.status(400).json({ error: "That's your own network: blocking it would lock you out." });
      const hours = [0, 1, 24, 168, 720].includes(Number(req.body.hours)) ? Number(req.body.hours) : 24;
      const reason = String(req.body.reason || "").trim().slice(0, 200) || null;
      await settings.blockNetwork(key, { reason, hours: hours || null, by: req.user.login });
      await audit(req, "network.block", `network:${key}`, `${hours ? `${hours} h` : "permanent"}${reason ? `: ${reason}` : ""}`);
      res.json({ ok: true, network: key });
    })
  );

  r.post(
    "/security/networks/delete",
    write,
    ah(async (req, res) => {
      const key = String(req.body.network || "").slice(0, 60);
      await settings.unblockNetwork(key);
      await audit(req, "network.unblock", `network:${key}`, null);
      res.json({ ok: true });
    })
  );

  // ---- audit log ----

  r.get(
    "/audit",
    ah(async (req, res) => {
      const months = Math.min(13, Math.max(1, parseInt(req.query.months, 10) || 3));
      res.json({ entries: await store.auditLog({ months, limit: 5000 }) });
    })
  );

  // ---- settings ----

  r.get(
    "/settings",
    ah(async (req, res) => {
      settings.forget();
      res.json({ settings: await settings.get() });
    })
  );

  r.post(
    "/settings",
    write,
    ah(async (req, res) => {
      const before = await settings.get();
      const after = await settings.save(req.body || {}, req.user.login);
      const changed = ["lookups_enabled", "signups_enabled", "maintenance"].filter((k) => before[k] !== after[k]).map((k) => `${k}: ${after[k] ? "on" : "off"}`);
      if (JSON.stringify(before.announcement) !== JSON.stringify(after.announcement)) changed.push(after.announcement ? `announcement: "${after.announcement.text}"` : "announcement removed");
      if (changed.length) await audit(req, "settings.update", "settings", changed.join("; "));
      res.json({ settings: after });
    })
  );

  // ---- system ----

  r.get(
    "/system",
    ah(async (req, res) => {
      const [table, ping, rate] = await Promise.all([store.tableStats().catch((e) => ({ error: e.message })), store.pingMs().catch(() => null), githubRate()]);
      const mem = process.memoryUsage();
      res.json({
        app: { name: config.APP_NAME, version: config.APP_VERSION || null, node: process.version, region: config.AWS_REGION, started_at: STARTED_AT },
        runtime: {
          lambda: process.env.AWS_LAMBDA_FUNCTION_NAME || null,
          memory_mb: Number(process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE) || null,
          rss_mb: Math.round(mem.rss / 1048576),
          heap_mb: Math.round(mem.heapUsed / 1048576),
          uptime_s: Math.round(process.uptime()),
          worker: config.WORKER_FUNCTION || "in-process",
        },
        database: { ...table, ping_ms: ping, endpoint: config.DYNAMODB_ENDPOINT ? "DynamoDB Local" : "AWS" },
        github: { app_configured: github.isAppConfigured(), app_slug: config.GITHUB_APP_SLUG, app_id: config.GITHUB_APP_ID, public_token: !!config.GITHUB_PUBLIC_TOKEN, rate },
        config: {
          public_url: config.PUBLIC_URL,
          session_days: config.SESSION_DAYS,
          public_cache_hours: config.PUBLIC_CACHE_HOURS,
          public_max_repos: config.PUBLIC_MAX_REPOS,
          public_max_profiles: config.PUBLIC_MAX_PROFILES,
          public_profile_ttl_days: config.PUBLIC_PROFILE_TTL_DAYS,
          lookup_concurrency: config.PUBLIC_LOOKUP_CONCURRENCY,
          api_rate_per_min: config.RATE_LIMIT_API_PER_MIN,
          lookups_per_hour: config.RATE_LIMIT_LOOKUPS_PER_HOUR,
          collect_concurrency: config.COLLECT_CONCURRENCY,
          github_timeout_ms: config.GITHUB_TIMEOUT_MS,
          trust_proxy: String(config.TRUST_PROXY),
          owners: config.ADMIN_USER_IDS.length,
        },
        warnings: deps.configWarnings(),
      });
    })
  );

  r.use((req, res) => notFound(res));
  return r;
}

const finiteOrNull = (n) => (Number.isFinite(n) ? n : null);

/** GitHub's rate limit for the lookup token (a /rate_limit call doesn't count against it). */
async function githubRate() {
  try {
    const data = await github.publicClient().json("/rate_limit");
    const core = data && data.resources && data.resources.core;
    return core ? { remaining: core.remaining, limit: core.limit, reset: new Date(core.reset * 1000).toISOString() } : null;
  } catch (e) {
    return { error: e.message.slice(0, 120) };
  }
}

/** An IPv4/IPv6 address, or a "x:x:x:x::/56" network, in the form rate limits and blocks use. */
function networkKey(raw, clientKey) {
  if (/^[0-9a-f:]+::\/56$/i.test(raw)) return raw.toLowerCase();
  if (net.isIP(raw)) return clientKey(raw);
  return null;
}

function securityChecks() {
  const https = config.PUBLIC_URL.startsWith("https://");
  return [
    { name: "HTTPS address", ok: https, detail: https ? "Cookies are Secure and HSTS is on." : "PUBLIC_URL isn't https://." },
    { name: "Session cookies", ok: true, detail: "HttpOnly, SameSite=Lax, stored hashed (SHA-256) in the database." },
    { name: "Content-Security-Policy", ok: true, detail: "Scripts only from this site; no inline scripts." },
    { name: "Cross-site requests", ok: true, detail: "Every change checks Origin / Referer." },
    { name: "Owners configured", ok: config.ADMIN_USER_IDS.length > 0, detail: `${config.ADMIN_USER_IDS.length} owner account(s) in ADMIN_USER_IDS.` },
    { name: "Lookup token", ok: !!config.GITHUB_PUBLIC_TOKEN, detail: config.GITHUB_PUBLIC_TOKEN ? "Set (5,000 requests an hour)." : "Not set: GitHub allows 60 lookup requests an hour." },
    { name: "GitHub App key", ok: github.isAppConfigured(), detail: github.isAppConfigured() ? "Configured." : "Sign-in and collection are off." },
  ];
}

module.exports = { createAdminRouter, roleOf, networkKey };
