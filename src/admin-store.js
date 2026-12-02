/**
 * Data access for the admin console: users, sessions, installations, cached lookups, the audit log and counts.
 *
 *   AUDIT#<YYYY-MM>  <time>#<rand>   one admin action (kept 400 days)
 */

const crypto = require("crypto");
const { PutCommand, GetCommand, QueryCommand } = require("@aws-sdk/lib-dynamodb");
const db = require("./db");

const I = () => db.internal;
const DAY = 86400 * 1000;

const byKind = (kind) => I().queryAll({ IndexName: "gsi1", KeyConditionExpression: "gsi1pk = :k", ExpressionAttributeValues: { ":k": kind } });

async function countPrefix(pk, prefix, filter) {
  let n = 0;
  let ExclusiveStartKey;
  do {
    const res = await I().send(
      new QueryCommand({
        TableName: I().TABLE(),
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :p)",
        ExpressionAttributeValues: { ":pk": pk, ":p": prefix, ...(filter ? filter.values : {}) },
        ...(filter ? { FilterExpression: filter.expr, ExpressionAttributeNames: filter.names } : {}),
        Select: "COUNT",
        ExclusiveStartKey,
      })
    );
    n += res.Count || 0;
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return n;
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

const userRow = (u) => ({
  id: u.id,
  login: u.login,
  avatar_url: u.avatar_url || null,
  created_at: u.created_at || null,
  last_login_at: u.last_login_at || null,
  last_active_at: u.last_active_at || null,
  role: u.role || null,
  blocked: !!u.blocked,
  blocked_reason: u.blocked_reason || null,
  blocked_at: u.blocked_at || null,
});

/** Every user, with how many live sessions, installations and repos each has. */
async function listUsers() {
  const users = (await byKind("USER")).map(userRow);
  await db.mapLimit(users, 16, async (u) => {
    const [sessions, installs] = await Promise.all([liveSessionCount(u.id), I().userInstallations(u.id)]);
    u.sessions = sessions;
    u.installations = installs.length;
    u.suspended = installs.some((i) => i.suspended);
    u.repos = (await Promise.all(installs.map((i) => I().countRepos(i.id)))).reduce((a, b) => a + b, 0);
    u.last_collected_at = installs.map((i) => i.last_collected_at).filter(Boolean).sort().pop() || null;
  });
  return users.sort((a, b) => String(b.last_active_at || b.last_login_at || "").localeCompare(String(a.last_active_at || a.last_login_at || "")));
}

const liveSessionCount = (userId) =>
  countPrefix(I().userKey(userId), "S#", { expr: "#e > :now", names: { "#e": "expires_at" }, values: { ":now": Date.now() } });

async function getUserDetail(userId) {
  const u = await db.getUser(userId);
  if (!u) return null;
  const items = await I().queryPrefix(I().userKey(userId), "S#");
  const now = Date.now();
  const sessions = items
    .filter((s) => !s.expires_at || s.expires_at > now)
    .map((s) => ({ id: s.sk.slice(2), created_at: s.created_at || null, expires_at: s.expires_at || null, device: s.device || null }))
    .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
  const installs = await db.installationsForUser(userId);
  for (const inst of installs) inst.repos = (await I().installationRepoItems(inst.id)).map((r) => ({ repo: r.repo, private: !!r.private }));
  return { user: userRow(u), sessions, installations: installs };
}

/** End one session (by its hash) or all of a user's sessions. Returns how many were ended. */
async function revokeSessions(userId, sessionId = null) {
  const items = await I().queryPrefix(I().userKey(userId), "S#");
  const doomed = items.filter((s) => !sessionId || s.sk === `S#${sessionId}`);
  await I().deleteAll(doomed.flatMap((s) => [{ pk: s.pk, sk: s.sk }, { pk: s.sk, sk: "META" }]));
  return doomed.length;
}

async function setBlocked(userId, blocked, { reason, by } = {}) {
  const key = { pk: I().userKey(userId), sk: "META" };
  if (blocked) {
    await I().updateExisting(key, { set: { blocked: true, blocked_reason: reason || null, blocked_at: new Date().toISOString(), blocked_by: by || null } });
    await revokeSessions(userId);
  } else {
    await I().updateExisting(key, { remove: ["blocked", "blocked_reason", "blocked_at", "blocked_by"] });
  }
}

/** Grant "admin" or "viewer" (read-only), or null to take the role away. */
async function setRole(userId, role) {
  const key = { pk: I().userKey(userId), sk: "META" };
  if (role) return I().updateExisting(key, { set: { role } });
  return I().updateExisting(key, { remove: ["role"] });
}

async function isBlocked(userId) {
  const u = await db.getUser(userId);
  return !!(u && u.blocked);
}

// ---------------------------------------------------------------------------
// Installations and lookups
// ---------------------------------------------------------------------------

async function listInstallations() {
  const rows = (await byKind("INST")).map((it) => ({ ...I().installationRow(it), created_at: it.created_at || null }));
  await db.mapLimit(rows, 16, async (r) => (r.repo_count = await I().countRepos(r.id)));
  return rows.sort((a, b) => String(a.account_login).localeCompare(String(b.account_login)));
}

async function installationRepos(id) {
  return (await I().installationRepoItems(id)).map((r) => ({ repo: r.repo, private: !!r.private }));
}

async function listProfiles() {
  const items = await byKind("PROFILE");
  return items
    .map((p) => ({
      login: p.display_login || p.login,
      key: p.login,
      name: p.name || null,
      avatar_url: p.avatar_url || null,
      public_repos: p.public_repos ?? null,
      fetched_at: p.fetched_at || null,
      last_viewed_at: p.last_viewed_at || null,
    }))
    .sort((a, b) => String(b.last_viewed_at || b.fetched_at || "").localeCompare(String(a.last_viewed_at || a.fetched_at || "")));
}

async function runningJobs() {
  const items = await byKind("JOB");
  return items.filter((j) => j.state === "running").map((j) => ({ login: j.gsi1sk, done: j.done || 0, total: j.total || 0, started_at: j.started_at || null }));
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

const month = (ms) => new Date(ms).toISOString().slice(0, 7);

/** Record an admin action. Never throws (the action already happened). */
async function audit({ actor, action, target = null, detail = null, network = null, device = null }) {
  try {
    const now = Date.now();
    await I().send(
      new PutCommand({
        TableName: I().TABLE(),
        Item: {
          pk: `AUDIT#${month(now)}`,
          sk: `${new Date(now).toISOString()}#${crypto.randomBytes(3).toString("hex")}`,
          actor_id: actor ? actor.id : null,
          actor_login: actor ? actor.login : "system",
          action,
          target: target == null ? null : String(target).slice(0, 200),
          detail: detail == null ? null : String(detail).slice(0, 500),
          network,
          device,
          ttl: I().epoch(now + 400 * DAY),
        },
      })
    );
  } catch (e) {
    console.error("Audit write failed:", e.message);
  }
}

/** Audit entries of the last `months` months, newest first. */
async function auditLog({ months = 3, limit = 1000 } = {}) {
  const now = new Date();
  const list = Array.from({ length: months }, (_, i) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  const rows = [];
  for (const m of list) {
    const items = await I().queryAll({ KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": `AUDIT#${m}` }, ScanIndexForward: false });
    for (const it of items) {
      rows.push({ id: it.sk, at: it.sk.split("#")[0], actor_id: it.actor_id, actor_login: it.actor_login, action: it.action, target: it.target, detail: it.detail, network: it.network, device: it.device });
      if (rows.length >= limit) return rows;
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Counts and table stats
// ---------------------------------------------------------------------------

async function counts() {
  const [users, installs, profiles, jobs] = await Promise.all([byKind("USER"), byKind("INST"), byKind("PROFILE"), byKind("JOB")]);
  const repoLists = await db.mapLimit(installs, 16, (i) => I().installationRepoItems(i.id));
  const tracked = new Set(repoLists.flat().map((r) => r.repo));
  const now = Date.now();
  const sessions = await db.mapLimit(users, 16, (u) => liveSessionCount(u.id));
  return {
    users: users.length,
    blocked_users: users.filter((u) => u.blocked).length,
    new_users_7d: users.filter((u) => u.created_at && now - Date.parse(u.created_at) < 7 * DAY).length,
    active_users_7d: users.filter((u) => u.last_active_at && now - Date.parse(u.last_active_at) < 7 * DAY).length,
    sessions: sessions.reduce((a, b) => a + b, 0),
    installations: installs.length,
    suspended: installs.filter((i) => i.suspended).length,
    collecting: installs.filter((i) => i.collecting_since && now - Date.parse(i.collecting_since) < 20 * 60 * 1000).length,
    never_collected: installs.filter((i) => !i.last_collected_at).length,
    stale: installs.filter((i) => !i.suspended && i.last_collected_at && now - Date.parse(i.last_collected_at) > 12 * 3600 * 1000).length,
    last_collected_at: installs.map((i) => i.last_collected_at).filter(Boolean).sort().pop() || null,
    repos_tracked: tracked.size,
    private_repos: new Set(repoLists.flat().filter((r) => r.private).map((r) => r.repo)).size,
    profiles: profiles.length,
    lookups_running: jobs.filter((j) => j.state === "running").length,
  };
}

/** DynamoDB's own (approximate, refreshed every ~6 hours) item count and size. */
async function tableStats() {
  const { DynamoDBClient, DescribeTableCommand } = require("@aws-sdk/client-dynamodb");
  const config = require("./config");
  const c = new DynamoDBClient({ region: config.AWS_REGION, ...(config.DYNAMODB_ENDPOINT ? { endpoint: config.DYNAMODB_ENDPOINT } : {}) });
  try {
    const { Table: t } = await c.send(new DescribeTableCommand({ TableName: config.TABLE_NAME }));
    return {
      name: t.TableName,
      status: t.TableStatus,
      items: t.ItemCount ?? null,
      bytes: t.TableSizeBytes ?? null,
      billing: (t.BillingModeSummary && t.BillingModeSummary.BillingMode) || "PROVISIONED",
      indexes: (t.GlobalSecondaryIndexes || []).map((g) => ({ name: g.IndexName, status: g.IndexStatus, items: g.ItemCount ?? null })),
      created_at: t.CreationDateTime ? new Date(t.CreationDateTime).toISOString() : null,
    };
  } finally {
    c.destroy();
  }
}

/** Database round trip, in ms. */
async function pingMs() {
  const t = process.hrtime.bigint();
  await I().send(new GetCommand({ TableName: I().TABLE(), Key: { pk: "PING", sk: "PING" } }));
  return Number(process.hrtime.bigint() - t) / 1e6;
}

module.exports = {
  listUsers,
  getUserDetail,
  revokeSessions,
  setBlocked,
  setRole,
  isBlocked,
  listInstallations,
  installationRepos,
  listProfiles,
  runningJobs,
  audit,
  auditLog,
  counts,
  tableStats,
  pingMs,
};
