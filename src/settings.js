/**
 * Settings the admin console can change without a redeploy, and the block lists. Every copy of the server reads them
 * from the database and keeps them for a few seconds, so a change reaches every Lambda instance within CACHE_MS.
 *
 *   CFG         SETTINGS          { announcement, lookups_enabled, signups_enabled, maintenance, ... }
 *   BLOCKNET    <network>         a blocked client network (clientKey form: an IPv4 address or an IPv6 /56)
 *   BLOCKLOGIN  <login>           a username whose public lookup is turned off (an owner asked to opt out)
 */

const { GetCommand, PutCommand, DeleteCommand } = require("@aws-sdk/lib-dynamodb");
const db = require("./db");

const CACHE_MS = 15 * 1000;
const I = () => db.internal;

const DEFAULTS = {
  announcement: null, // { text, tone: "info" | "warning", until: ISO date or null }
  lookups_enabled: true,
  signups_enabled: true,
  maintenance: false, // read-only: no sign-ins, lookups or "Collect now"; the schedule keeps collecting
  updated_at: null,
  updated_by: null,
};

let cache = null; // { at, settings, nets: Set, logins: Set }

async function load() {
  const [cfg, nets, logins] = await Promise.all([
    I().send(new GetCommand({ TableName: I().TABLE(), Key: { pk: "CFG", sk: "SETTINGS" } })).then((r) => r.Item || {}),
    I().queryAll({ KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": "BLOCKNET" } }),
    I().queryAll({ KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": "BLOCKLOGIN" } }),
  ]);
  const now = Date.now();
  const settings = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) if (cfg[k] !== undefined) settings[k] = cfg[k];
  return {
    at: now,
    settings,
    nets: new Map(nets.filter((n) => !n.expires_at || n.expires_at > now).map((n) => [n.sk, n])),
    logins: new Map(logins.map((l) => [l.sk, l])),
  };
}

/** Current settings and block lists. If the database can't be reached: the last copy, or the defaults. */
async function current() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  try {
    cache = await load();
  } catch {
    cache = cache ? { ...cache, at: Date.now() - CACHE_MS + 2000 } : { at: Date.now() - CACHE_MS + 2000, settings: { ...DEFAULTS }, nets: new Map(), logins: new Map() };
  }
  return cache;
}

const get = async () => (await current()).settings;
const forget = () => (cache = null);

/** The announcement to show now (null once its end time has passed). */
function activeAnnouncement(s) {
  const a = s.announcement;
  if (!a || !a.text) return null;
  if (a.until && Date.parse(a.until) < Date.now()) return null;
  return { text: a.text, tone: a.tone === "warning" ? "warning" : "info" };
}

const BOOLS = ["lookups_enabled", "signups_enabled", "maintenance"];

/** Save a partial change. Returns the new settings. */
async function save(patch, actor) {
  const s = { ...(await load()).settings };
  for (const k of BOOLS) if (typeof patch[k] === "boolean") s[k] = patch[k];
  if ("announcement" in patch) {
    const a = patch.announcement;
    if (!a || !String(a.text || "").trim()) s.announcement = null;
    else {
      const until = a.until && !Number.isNaN(Date.parse(a.until)) ? new Date(a.until).toISOString() : null;
      s.announcement = { text: String(a.text).trim().slice(0, 280), tone: a.tone === "warning" ? "warning" : "info", until };
    }
  }
  s.updated_at = new Date().toISOString();
  s.updated_by = actor || null;
  await I().send(new PutCommand({ TableName: I().TABLE(), Item: { pk: "CFG", sk: "SETTINGS", ...s } }));
  forget();
  return s;
}

// ---- block lists ----

async function isNetworkBlocked(key) {
  return (await current()).nets.has(key);
}

async function isLoginBlocked(login) {
  return (await current()).logins.has(String(login).toLowerCase());
}

async function blockNetwork(key, { reason, hours, by }) {
  const now = Date.now();
  const expires = hours ? now + hours * 3600 * 1000 : null;
  await I().send(
    new PutCommand({
      TableName: I().TABLE(),
      Item: { pk: "BLOCKNET", sk: key, reason: reason || null, by: by || null, at: now, expires_at: expires, ...(expires ? { ttl: I().epoch(expires) + 60 } : {}) },
    })
  );
  forget();
}

async function unblockNetwork(key) {
  await I().send(new DeleteCommand({ TableName: I().TABLE(), Key: { pk: "BLOCKNET", sk: key } }));
  forget();
}

async function blockLogin(login, { reason, by }) {
  await I().send(new PutCommand({ TableName: I().TABLE(), Item: { pk: "BLOCKLOGIN", sk: login.toLowerCase(), reason: reason || null, by: by || null, at: Date.now() } }));
  forget();
}

async function unblockLogin(login) {
  await I().send(new DeleteCommand({ TableName: I().TABLE(), Key: { pk: "BLOCKLOGIN", sk: login.toLowerCase() } }));
  forget();
}

async function blockedNetworks() {
  return [...(await load()).nets.values()].map((n) => ({ network: n.sk, reason: n.reason, by: n.by, at: n.at, expires_at: n.expires_at || null }));
}

async function blockedLogins() {
  return [...(await load()).logins.values()].map((l) => ({ login: l.sk, reason: l.reason, by: l.by, at: l.at }));
}

module.exports = {
  DEFAULTS,
  current,
  get,
  forget,
  activeAnnouncement,
  save,
  isNetworkBlocked,
  isLoginBlocked,
  blockNetwork,
  unblockNetwork,
  blockLogin,
  unblockLogin,
  blockedNetworks,
  blockedLogins,
};
