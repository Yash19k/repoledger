/**
 * Storage on Amazon DynamoDB: one on-demand table, keyed pk/sk, with two indexes.
 *
 *   R#<repo>      V#<date>  C#<date>  W#<week>  S#<date>  I#<date>   daily traffic, weekly commits, stars, issues/PRs
 *                 SNAP#referrers  SNAP#paths  SNAP#contributors      latest point-in-time lists
 *                 T#I#<installation>  T#P#<login>                    who tracks this repo (decides what purge keeps)
 *   I#<id>        META, R#<repo>                                     GitHub App installation and its repos
 *   U#<id>        META, S#<hash>                                     signed-in user and their sessions
 *   S#<hash>      META                                               session (expires by TTL)
 *   P#<login>     META, R#<repo>                                     cached public lookup and its repos
 *   J#<login>     META                                               public lookup job (progress, result)
 *   RL#<bucket>   <window>                                           rate-limit counter (expires by TTL)
 *   X#<id>        CANCEL                                             "delete my data" arrived mid-collection
 *
 * gsi1 lists items by kind (installations, profiles, running lookups); gsi2 finds installations by account.
 * Every function keeps the shape the Postgres version had, so the server and collector didn't change.
 */

const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
  BatchWriteCommand,
  BatchGetCommand,
  TransactWriteCommand,
} = require("@aws-sdk/lib-dynamodb");
const config = require("./config");

let doc = null;

/** The DynamoDB document client (tests replace this to simulate an outage). */
function client() {
  if (!doc) {
    const base = new DynamoDBClient({
      region: config.AWS_REGION,
      ...(config.DYNAMODB_ENDPOINT ? { endpoint: config.DYNAMODB_ENDPOINT } : {}),
      maxAttempts: 4,
    });
    doc = DynamoDBDocumentClient.from(base, { marshallOptions: { removeUndefinedValues: true } });
  }
  return doc;
}

async function closePool() {
  if (doc) {
    doc.destroy();
    doc = null;
  }
}

const TABLE = () => config.TABLE_NAME;
const send = (cmd) => module.exports.client().send(cmd);
const nowIso = () => new Date().toISOString();
const epoch = (ms) => Math.floor(ms / 1000);

const TRAFFIC_TABLES = ["traffic_views", "traffic_clones", "referrers", "popular_paths"];
const PUBLIC_TABLES = ["commit_activity", "contributors", "issue_pr_stats", "star_stats"];

// Sort-key prefixes inside a repo's partition, split by whether the data is private (traffic) or public.
const TRAFFIC_PREFIXES = ["V#", "C#", "SNAP#referrers", "SNAP#paths"];
const PUBLIC_PREFIXES = ["W#", "S#", "I#", "SNAP#contributors"];

const repoKey = (repo) => `R#${repo}`;
const instKey = (id) => `I#${id}`;
const userKey = (id) => `U#${id}`;
const profileKey = (login) => `P#${login.toLowerCase()}`;
const jobKey = (login) => `J#${login.toLowerCase()}`;

// ---------------------------------------------------------------------------
// Low-level helpers
// ---------------------------------------------------------------------------

/** Every item of a query, following pagination. */
async function queryAll(input) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const res = await send(new QueryCommand({ TableName: TABLE(), ...input, ExclusiveStartKey }));
    items.push(...(res.Items || []));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

const queryPrefix = (pk, prefix, extra = {}) =>
  queryAll({
    KeyConditionExpression: "pk = :pk AND begins_with(sk, :p)",
    ExpressionAttributeValues: { ":pk": pk, ":p": prefix },
    ...extra,
  });

async function exists(pk, prefix) {
  const res = await send(
    new QueryCommand({
      TableName: TABLE(),
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :p)",
      ExpressionAttributeValues: { ":pk": pk, ":p": prefix },
      Limit: 1,
      ProjectionExpression: "pk",
    })
  );
  return (res.Items || []).length > 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Batch puts/deletes, 25 per request, retrying whatever DynamoDB sends back unprocessed. */
async function batchWrite(requests) {
  for (let i = 0; i < requests.length; i += 25) {
    let pending = { [TABLE()]: requests.slice(i, i + 25) };
    for (let attempt = 0; pending && pending[TABLE()]?.length; attempt++) {
      if (attempt > 8) throw new Error("DynamoDB kept refusing a batch write");
      if (attempt) await sleep(50 * 2 ** attempt);
      const res = await send(new BatchWriteCommand({ RequestItems: pending }));
      pending = res.UnprocessedItems && Object.keys(res.UnprocessedItems).length ? res.UnprocessedItems : null;
    }
  }
}

const putAll = (items) => batchWrite(items.map((Item) => ({ PutRequest: { Item } })));
const deleteAll = (keys) => batchWrite(keys.map(({ pk, sk }) => ({ DeleteRequest: { Key: { pk, sk } } })));

/** Items by key, 100 per request (missing items are left out). */
async function batchGet(keys) {
  const out = [];
  for (let i = 0; i < keys.length; i += 100) {
    let pending = { [TABLE()]: { Keys: keys.slice(i, i + 100) } };
    for (let attempt = 0; pending; attempt++) {
      if (attempt > 8) throw new Error("DynamoDB kept refusing a batch read");
      if (attempt) await sleep(50 * 2 ** attempt);
      const res = await send(new BatchGetCommand({ RequestItems: pending }));
      out.push(...((res.Responses && res.Responses[TABLE()]) || []));
      pending = res.UnprocessedKeys && Object.keys(res.UnprocessedKeys).length ? res.UnprocessedKeys : null;
    }
  }
  return out;
}

/** Run `fn` over `items` with at most `limit` at once; results keep the input order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const isConditionFailure = (e) => e && (e.name === "ConditionalCheckFailedException" || e.name === "TransactionCanceledException");

/**
 * An UpdateItem with every attribute name behind a placeholder (DynamoDB reserves hundreds of words, such as
 * name, state, total and ttl). spec: { set, setIfMissing, add, remove }; `condition` may use the same #names via
 * `names` and :values via `values`.
 */
function update(Key, { set = {}, setIfMissing = {}, add = {}, remove = [] }, { condition, names = {}, values = {}, returnNew = false } = {}) {
  const ExpressionAttributeNames = { ...names };
  const ExpressionAttributeValues = { ...values };
  let i = 0;
  const ref = (attr, value) => {
    const k = i++;
    ExpressionAttributeNames[`#u${k}`] = attr;
    if (value !== undefined) ExpressionAttributeValues[`:u${k}`] = value;
    return [`#u${k}`, `:u${k}`];
  };
  const sets = [
    ...Object.entries(set).map(([a, v]) => {
      const [n, val] = ref(a, v);
      return `${n} = ${val}`;
    }),
    ...Object.entries(setIfMissing).map(([a, v]) => {
      const [n, val] = ref(a, v);
      return `${n} = if_not_exists(${n}, ${val})`;
    }),
  ];
  const adds = Object.entries(add).map(([a, v]) => ref(a, v).join(" "));
  const removes = remove.map((a) => ref(a)[0]);
  const UpdateExpression = [
    sets.length && `SET ${sets.join(", ")}`,
    adds.length && `ADD ${adds.join(", ")}`,
    removes.length && `REMOVE ${removes.join(", ")}`,
  ]
    .filter(Boolean)
    .join(" ");
  return send(
    new UpdateCommand({
      TableName: TABLE(),
      Key,
      UpdateExpression,
      ExpressionAttributeNames,
      ...(Object.keys(ExpressionAttributeValues).length ? { ExpressionAttributeValues } : {}),
      ...(condition ? { ConditionExpression: condition } : {}),
      ...(returnNew ? { ReturnValues: "UPDATED_NEW" } : {}),
    })
  );
}

/** update() that does nothing when the item is gone (or `condition` fails). Returns { rowCount } like pg did. */
async function updateExisting(Key, spec, { condition, names, values } = {}) {
  try {
    await update(Key, spec, { condition: `attribute_exists(pk)${condition ? ` AND (${condition})` : ""}`, names, values });
    return { rowCount: 1 };
  } catch (e) {
    if (isConditionFailure(e)) return { rowCount: 0 };
    throw e;
  }
}

/** Dashboard reads: an outage shows empty charts instead of an error page. */
async function orEmpty(fn) {
  try {
    return await fn();
  } catch (e) {
    console.warn("Database query failed:", e.message);
    return [];
  }
}

/** Readiness check: resolves when the database answers within `ms`. */
async function ping(ms = 3000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Database did not answer in time")), ms);
  });
  try {
    await Promise.race([send(new GetCommand({ TableName: TABLE(), Key: { pk: "PING", sk: "PING" } })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Stats writes (collector)
// ---------------------------------------------------------------------------

const daily = (prefix, a, b) => (repo, rows) =>
  putAll(rows.map((r) => ({ pk: repoKey(repo), sk: `${prefix}${r.date}`, [a]: r.total, [b]: r.uniques })));

const upsertViews = daily("V#", "total_views", "unique_visitors");
const upsertClones = daily("C#", "total_clones", "unique_cloners");

/** Referrers, popular paths and contributors are point-in-time lists: each collection replaces the last. */
const snapshot = (name, map) => (repo, rows) =>
  send(new PutCommand({ TableName: TABLE(), Item: { pk: repoKey(repo), sk: `SNAP#${name}`, rows: rows.map(map), collected_at: nowIso() } }));

const upsertReferrers = snapshot("referrers", (r) => ({ referrer: r.referrer, total_count: r.total, unique_count: r.uniques }));
const upsertPopularPaths = snapshot("paths", (r) => ({ path: r.path, total_count: r.total, unique_count: r.uniques }));
const upsertContributors = snapshot("contributors", (r) => ({ author: r.author, total_commits: r.total }));

const upsertCommitActivity = (repo, rows) =>
  putAll(
    rows.map((r) => ({
      pk: repoKey(repo),
      sk: `W#${r.week_start}`,
      total_commits: r.total,
      additions: r.additions,
      deletions: r.deletions,
    }))
  );

const upsertStarStats = (repo, snapshotDate, stars) =>
  send(new PutCommand({ TableName: TABLE(), Item: { pk: repoKey(repo), sk: `S#${snapshotDate}`, stars } }));

/** Reconstructed history, written only when a repo has no star data yet (see collect-repo). rows: [{date, stars}] */
const insertStarHistory = (repo, rows) => putAll(rows.map((r) => ({ pk: repoKey(repo), sk: `S#${r.date}`, stars: r.stars })));

const hasStarHistory = (repo) => exists(repoKey(repo), "S#");

const upsertIssuePrStats = (repo, snapshotDate, openIssues, closedIssues, openPrs, mergedPrs) =>
  send(
    new PutCommand({
      TableName: TABLE(),
      Item: {
        pk: repoKey(repo),
        sk: `I#${snapshotDate}`,
        open_issues: openIssues,
        closed_issues: closedIssues,
        open_prs: openPrs,
        merged_prs: mergedPrs,
      },
    })
  );

// ---------------------------------------------------------------------------
// Stats reads (dashboard): return [] on failure
// ---------------------------------------------------------------------------

const PARALLEL_READS = 16;

/** Rows of one kind for each repo between two dates, ordered by date like the SQL version. */
function rangeRows(prefix, dateCol, cols) {
  return (repos, start, end) =>
    orEmpty(async () => {
      const perRepo = await mapLimit(repos, PARALLEL_READS, (repo) =>
        queryAll({
          KeyConditionExpression: "pk = :pk AND sk BETWEEN :a AND :b",
          ExpressionAttributeValues: { ":pk": repoKey(repo), ":a": `${prefix}${start}`, ":b": `${prefix}${end}` },
        }).then((items) =>
          items.map((it) => {
            const row = { repo, [dateCol]: it.sk.slice(prefix.length) };
            for (const c of cols) row[c] = it[c] ?? null;
            return row;
          })
        )
      );
      return perRepo.flat().sort((x, y) => (x[dateCol] < y[dateCol] ? -1 : x[dateCol] > y[dateCol] ? 1 : 0));
    });
}

const getViews = rangeRows("V#", "date", ["total_views", "unique_visitors"]);
const getClones = rangeRows("C#", "date", ["total_clones", "unique_cloners"]);
const getCommitActivity = rangeRows("W#", "week_start", ["total_commits", "additions", "deletions"]);
const getStarStats = rangeRows("S#", "snapshot_date", ["stars"]);
const getIssuePrStats = rangeRows("I#", "snapshot_date", ["open_issues", "closed_issues", "open_prs", "merged_prs"]);

/** Each repo's latest list, flattened to rows and ordered by repo then key (as SQL's DISTINCT ON did). */
function snapshotRows(name, key) {
  return (repos) =>
    orEmpty(async () => {
      if (!repos.length) return [];
      const items = await batchGet(repos.map((repo) => ({ pk: repoKey(repo), sk: `SNAP#${name}` })));
      const rows = [];
      for (const it of items) {
        const repo = it.pk.slice(2);
        const seen = new Set();
        for (const r of it.rows || []) {
          if (seen.has(r[key])) continue;
          seen.add(r[key]);
          rows.push({ repo, ...r });
        }
      }
      return rows.sort((a, b) => (a.repo === b.repo ? String(a[key]).localeCompare(String(b[key])) : a.repo < b.repo ? -1 : 1));
    });
}

const getReferrers = snapshotRows("referrers", "referrer");
const getPopularPaths = snapshotRows("paths", "path");
const getContributors = snapshotRows("contributors", "author");

// ---------------------------------------------------------------------------
// Users & sessions
// ---------------------------------------------------------------------------

/** Records a sign-in. Users are listed by kind in gsi1 (the admin console's user list). */
function upsertUser({ id, login, avatar_url }) {
  const now = nowIso();
  return update(
    { pk: userKey(id), sk: "META" },
    { set: { id, login, avatar_url: avatar_url ?? null, last_login_at: now, gsi1pk: "USER", gsi1sk: String(id) }, setIfMissing: { created_at: now } }
  );
}

/** A user's record, or null. Throws on database errors. */
async function getUser(id) {
  return (await send(new GetCommand({ TableName: TABLE(), Key: { pk: userKey(id), sk: "META" }, ConsistentRead: true }))).Item || null;
}

/** `device` is a short description of the browser ("Chrome on Windows"), shown in the admin console. */
function createSession(userId, tokenHash, expiresAt, device = null) {
  const ms = new Date(expiresAt).getTime();
  const ttl = epoch(ms);
  const created = Date.now();
  return send(
    new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: TABLE(), Item: { pk: `S#${tokenHash}`, sk: "META", user_id: userId, expires_at: ms, created_at: created, device, ttl } } },
        { Put: { TableName: TABLE(), Item: { pk: userKey(userId), sk: `S#${tokenHash}`, expires_at: ms, created_at: created, device, ttl } } },
      ],
    })
  );
}

/** Throws on database errors so callers can tell "signed out" from "database down". Blocked users are signed out. */
async function getSessionUser(tokenHash) {
  const s = (await send(new GetCommand({ TableName: TABLE(), Key: { pk: `S#${tokenHash}`, sk: "META" } }))).Item;
  // TTL deletion can lag by a day or two, so expiry is checked here too.
  if (!s || s.expires_at <= Date.now()) return null;
  const u = (await send(new GetCommand({ TableName: TABLE(), Key: { pk: userKey(s.user_id), sk: "META" } }))).Item;
  if (!u || u.blocked) return null;
  return { id: u.id, login: u.login, avatar_url: u.avatar_url ?? null, role: u.role || null, last_active_at: u.last_active_at || null };
}

async function deleteSession(tokenHash) {
  const s = (await send(new GetCommand({ TableName: TABLE(), Key: { pk: `S#${tokenHash}`, sk: "META" } }))).Item;
  const keys = [{ pk: `S#${tokenHash}`, sk: "META" }];
  if (s) keys.push({ pk: userKey(s.user_id), sk: `S#${tokenHash}` });
  await deleteAll(keys);
}

/** Expired sessions are removed by the table's TTL; nothing to do here. */
const deleteExpiredSessions = async () => {};

/** Delete a user and all their sessions. */
async function deleteUser(userId) {
  const items = await queryAll({ KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": userKey(userId) } });
  const keys = items.map(({ pk, sk }) => ({ pk, sk }));
  for (const it of items) if (it.sk.startsWith("S#")) keys.push({ pk: it.sk, sk: "META" });
  await deleteAll(keys);
}

// ---------------------------------------------------------------------------
// GitHub App installations
// ---------------------------------------------------------------------------

function upsertInstallation({ id, account_id, account_login, account_type, suspended }) {
  return update(
    { pk: instKey(id), sk: "META" },
    {
      set: {
        id,
        account_id,
        account_login,
        account_type,
        suspended: !!suspended,
        gsi1pk: "INST",
        gsi1sk: String(id),
        gsi2pk: `A#${account_id}`,
        gsi2sk: String(id),
      },
      setIfMissing: { created_at: nowIso() },
    }
  );
}

const installationRow = (it) => ({
  id: it.id,
  account_id: it.account_id,
  account_login: it.account_login,
  account_type: it.account_type,
  suspended: !!it.suspended,
  last_collected_at: it.last_collected_at || null,
  collecting_since: it.collecting_since || null,
});

/** One installation, read consistently (right after a write). */
async function getInstallation(id) {
  const it = (await send(new GetCommand({ TableName: TABLE(), Key: { pk: instKey(id), sk: "META" }, ConsistentRead: true }))).Item;
  return it ? installationRow(it) : null;
}

const allInstallations = () =>
  queryAll({ IndexName: "gsi1", KeyConditionExpression: "gsi1pk = :k", ExpressionAttributeValues: { ":k": "INST" } });

async function listInstallationIds() {
  return (await allInstallations()).map((it) => it.id);
}

/** installation id -> when it was last collected (ms since epoch; 0 if never). */
async function installationCollectedTimes() {
  return new Map((await allInstallations()).map((it) => [it.id, it.last_collected_at ? new Date(it.last_collected_at).getTime() : 0]));
}

async function countRepos(installationId) {
  let n = 0;
  let ExclusiveStartKey;
  do {
    const res = await send(
      new QueryCommand({
        TableName: TABLE(),
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :p)",
        ExpressionAttributeValues: { ":pk": instKey(installationId), ":p": "R#" },
        Select: "COUNT",
        ExclusiveStartKey,
      })
    );
    n += res.Count || 0;
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return n;
}

async function userInstallations(userId) {
  const items = await queryAll({
    IndexName: "gsi2",
    KeyConditionExpression: "gsi2pk = :k",
    ExpressionAttributeValues: { ":k": `A#${userId}` },
  });
  return items.map(installationRow).sort((a, b) => a.id - b.id);
}

async function installationsForUser(userId) {
  const rows = await userInstallations(userId);
  await mapLimit(rows, PARALLEL_READS, async (r) => (r.repo_count = await countRepos(r.id)));
  return rows;
}

const installationRepoItems = (installationId) => queryPrefix(instKey(installationId), "R#");

/** Replace an installation's repo list; returns repos that were removed. */
async function replaceInstallationRepos(installationId, repos) {
  const current = (await installationRepoItems(installationId)).map((it) => it.repo);
  const next = new Set(repos.map((r) => r.repo));
  const removed = current.filter((r) => !next.has(r));
  await deleteAll(
    removed.flatMap((repo) => [
      { pk: instKey(installationId), sk: `R#${repo}` },
      { pk: repoKey(repo), sk: `T#I#${installationId}` },
    ])
  );
  // Plain puts: a scheduled run and a "Collect now" can overlap without failing each other.
  await putAll(
    repos.flatMap((r) => [
      { pk: instKey(installationId), sk: `R#${r.repo}`, repo: r.repo, private: !!r.private },
      { pk: repoKey(r.repo), sk: `T#I#${installationId}`, private: !!r.private },
    ])
  );
  return removed;
}

/** Delete an installation; returns the repos it covered. */
async function deleteInstallation(installationId) {
  const items = await queryAll({ KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": instKey(installationId) } });
  const repos = items.filter((it) => it.sk.startsWith("R#")).map((it) => it.repo);
  await deleteAll([
    ...items.map(({ pk, sk }) => ({ pk, sk })),
    ...repos.map((repo) => ({ pk: repoKey(repo), sk: `T#I#${installationId}` })),
  ]);
  return repos;
}

// Installations may be deleted mid-collection: never re-create one by updating it.
const markInstallationCollected = (id) => updateExisting({ pk: instKey(id), sk: "META" }, { set: { last_collected_at: nowIso() } });
const markCollecting = (id) => updateExisting({ pk: instKey(id), sk: "META" }, { set: { collecting_since: nowIso() } });
const clearCollecting = (id) => updateExisting({ pk: instKey(id), sk: "META" }, { remove: ["collecting_since"] });

/** "Delete my data" arrived while a collection runs: the collector checks this between repos. */
const markCancelled = (id) =>
  send(new PutCommand({ TableName: TABLE(), Item: { pk: `X#${id}`, sk: "CANCEL", ttl: epoch(Date.now() + 2 * 3600 * 1000) } }));
const isCancelled = async (id) =>
  !!(await send(new GetCommand({ TableName: TABLE(), Key: { pk: `X#${id}`, sk: "CANCEL" }, ConsistentRead: true }))).Item;
const clearCancelled = (id) => send(new DeleteCommand({ TableName: TABLE(), Key: { pk: `X#${id}`, sk: "CANCEL" } }));

/**
 * Remove stored stats for repos nobody tracks any more.
 * Traffic is private: deleted once no installation covers the repo.
 * Public stats are kept while a public lookup still lists the repo.
 */
async function purgeRepos(repos) {
  if (!repos.length) return;
  await mapLimit([...new Set(repos)], 4, async (repo) => {
    const items = await queryAll({
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": repoKey(repo) },
      ConsistentRead: true,
      ProjectionExpression: "pk, sk",
    });
    if (items.some((it) => it.sk.startsWith("T#I#"))) return;
    const listed = items.some((it) => it.sk.startsWith("T#P#"));
    const prefixes = listed ? TRAFFIC_PREFIXES : [...TRAFFIC_PREFIXES, ...PUBLIC_PREFIXES];
    await deleteAll(items.filter((it) => prefixes.some((p) => it.sk.startsWith(p))));
  });
}

async function visibleRepos(userId) {
  const installs = (await userInstallations(userId)).filter((i) => !i.suspended);
  const lists = await mapLimit(installs, PARALLEL_READS, (i) => installationRepoItems(i.id));
  return [...new Set(lists.flat().map((it) => it.repo))].sort();
}

const visibleReposForUser = (userId) => orEmpty(() => visibleRepos(userId));

async function hasDataForUser(userId) {
  try {
    const repos = await visibleRepos(userId);
    for (let i = 0; i < repos.length; i += PARALLEL_READS) {
      const found = await Promise.all(repos.slice(i, i + PARALLEL_READS).map(hasStarHistory));
      if (found.some(Boolean)) return true;
    }
    return false;
  } catch (e) {
    console.warn("Database query failed:", e.message);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Public profiles (username lookups)
// ---------------------------------------------------------------------------

const PROFILE_FIELDS = ["login", "github_id", "display_login", "name", "avatar_url", "html_url", "account_type", "public_repos", "fetched_at", "last_viewed_at"];

function profileRow(it) {
  const row = {};
  for (const f of PROFILE_FIELDS) row[f] = it[f] ?? null;
  return row;
}

async function getProfile(login) {
  const it = (await send(new GetCommand({ TableName: TABLE(), Key: { pk: profileKey(login), sk: "META" } }))).Item;
  return it ? profileRow(it) : null;
}

/** Save a profile and its public repo list; returns repos no longer listed. */
async function replaceProfile(profile, repos) {
  const key = profile.login.toLowerCase();
  await update(
    { pk: profileKey(key), sk: "META" },
    {
      set: {
        login: key,
        github_id: profile.id ?? null,
        display_login: profile.login,
        name: profile.name ?? null,
        avatar_url: profile.avatar_url ?? null,
        html_url: profile.html_url ?? null,
        account_type: profile.type ?? null,
        public_repos: profile.public_repos ?? null,
        gsi1pk: "PROFILE",
        gsi1sk: key,
      },
    }
  );
  const current = (await queryPrefix(profileKey(key), "R#")).map((it) => it.repo);
  const next = new Set(repos.map((r) => r.full_name));
  const removed = current.filter((r) => !next.has(r));
  await deleteAll(
    removed.flatMap((repo) => [
      { pk: profileKey(key), sk: `R#${repo}` },
      { pk: repoKey(repo), sk: `T#P#${key}` },
    ])
  );
  await putAll(
    repos.flatMap((r) => [
      {
        pk: profileKey(key),
        sk: `R#${r.full_name}`,
        repo: r.full_name,
        description: r.description ?? null,
        stars: r.stargazers_count ?? null,
        pushed_at: r.pushed_at ?? null,
      },
      { pk: repoKey(r.full_name), sk: `T#P#${key}` },
    ])
  );
  return removed;
}

const markProfileFetched = (login) => updateExisting({ pk: profileKey(login), sk: "META" }, { set: { fetched_at: nowIso() } });

/** Record a view. At most one write per profile per hour, so busy profiles don't cost a write per page view. */
const touchProfile = (login) =>
  updateExisting(
    { pk: profileKey(login), sk: "META" },
    { set: { last_viewed_at: nowIso() } },
    {
      condition: "attribute_not_exists(#lv) OR #lv < :hourAgo",
      names: { "#lv": "last_viewed_at" },
      values: { ":hourAgo": new Date(Date.now() - 3600 * 1000).toISOString() },
    }
  );

/** Never show a repo its owner's installation reports as private (e.g. made private after it was cached). */
async function isPrivateSomewhere(repo) {
  const items = await queryPrefix(repoKey(repo), "T#I#");
  return items.some((it) => it.private);
}

function profileRepos(login) {
  return orEmpty(async () => {
    const items = await queryPrefix(profileKey(login), "R#");
    const hidden = await mapLimit(items, PARALLEL_READS, (it) => isPrivateSomewhere(it.repo));
    return items
      .filter((_, i) => !hidden[i])
      .map((it) => ({ repo: it.repo, description: it.description ?? null, stars: it.stars ?? null, pushed_at: it.pushed_at ?? null }))
      .sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0));
  });
}

/** Delete a cached profile; returns its repos. */
async function deleteProfile(login) {
  const key = login.toLowerCase();
  const items = await queryAll({ KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": profileKey(key) } });
  const repos = items.filter((it) => it.sk.startsWith("R#")).map((it) => it.repo);
  await deleteAll([...items.map(({ pk, sk }) => ({ pk, sk })), ...repos.map((repo) => ({ pk: repoKey(repo), sk: `T#P#${key}` }))]);
  return repos;
}

/**
 * Delete cached lookups, and their stats (unless an installation or another lookup still uses them):
 *   - lookups nobody has opened for `days` days
 *   - lookups that never finished, except the logins in `skip` (lookups running right now)
 *   - beyond the `max` most recently opened, so lookups can never fill the database (and starve owners' traffic)
 * Returns how many profiles were deleted.
 */
async function pruneProfiles(days, skip = [], max = null) {
  const items = await queryAll({ IndexName: "gsi1", KeyConditionExpression: "gsi1pk = :k", ExpressionAttributeValues: { ":k": "PROFILE" } });
  const skipped = new Set(skip.map((s) => s.toLowerCase()));
  const cutoff = Date.now() - days * 86400 * 1000;
  const seen = (it) => it.last_viewed_at || it.fetched_at || null;
  // Most recently opened first, never-opened last (like ORDER BY ... DESC NULLS LAST, login).
  const ranked = [...items].sort((a, b) => {
    const x = seen(a);
    const y = seen(b);
    if (x !== y) return !x ? 1 : !y ? -1 : x < y ? 1 : -1;
    return a.login < b.login ? -1 : 1;
  });
  const limit = max ?? Infinity;
  const doomed = ranked.filter((it, i) => {
    if (skipped.has(it.login)) return false;
    const when = seen(it);
    return !when || new Date(when).getTime() < cutoff || i >= limit;
  });
  for (const it of doomed) await purgeRepos(await deleteProfile(it.login));
  return doomed.length;
}

// ---------------------------------------------------------------------------
// Public lookup jobs (progress shared between the web and worker functions)
// ---------------------------------------------------------------------------

function jobRow(it) {
  return {
    state: it.state,
    done: it.done || 0,
    total: it.total || 0,
    message: it.message || "",
    startedAt: it.started_at || 0,
    finishedAt: it.finished_at || 0,
  };
}

async function getJob(login) {
  const it = (await send(new GetCommand({ TableName: TABLE(), Key: { pk: jobKey(login), sk: "META" }, ConsistentRead: true }))).Item;
  return it ? jobRow(it) : null;
}

/** Claim the lookup for `login`. False when one is already running (and not abandoned for `staleMs`). */
async function startJob(login, staleMs) {
  const now = Date.now();
  try {
    await send(
      new PutCommand({
        TableName: TABLE(),
        Item: {
          pk: jobKey(login),
          sk: "META",
          state: "running",
          done: 0,
          total: 0,
          started_at: now,
          gsi1pk: "JOB",
          gsi1sk: login.toLowerCase(),
          ttl: epoch(now + 86400 * 1000),
        },
        ConditionExpression: "attribute_not_exists(pk) OR #s <> :running OR started_at < :stale",
        ExpressionAttributeNames: { "#s": "state" },
        ExpressionAttributeValues: { ":running": "running", ":stale": now - staleMs },
      })
    );
    return true;
  } catch (e) {
    if (isConditionFailure(e)) return false;
    throw e;
  }
}

const setJobTotal = (login, total) => update({ pk: jobKey(login), sk: "META" }, { set: { total } });
const addJobDone = (login) => update({ pk: jobKey(login), sk: "META" }, { add: { done: 1 } });

/** Finished jobs keep their result for a while (so the page can show it), then expire. */
const finishJob = (login, state, message = "") =>
  update(
    { pk: jobKey(login), sk: "META" },
    { set: { state, message, finished_at: Date.now(), ttl: epoch(Date.now() + 3600 * 1000) }, remove: ["gsi1pk", "gsi1sk"] }
  );

/** Logins with a lookup running now (started within `staleMs`). */
async function runningJobs(staleMs) {
  const items = await queryAll({ IndexName: "gsi1", KeyConditionExpression: "gsi1pk = :k", ExpressionAttributeValues: { ":k": "JOB" } });
  const after = Date.now() - staleMs;
  return items.filter((it) => it.state === "running" && it.started_at > after).map((it) => it.gsi1sk);
}

// ---------------------------------------------------------------------------
// Rate limits (shared by every copy of the web function)
// ---------------------------------------------------------------------------

/** Count one hit in the current fixed window. Returns { count, resetMs }. */
async function hitRateLimit(bucket, key, windowMs) {
  const now = Date.now();
  const window = Math.floor(now / windowMs);
  const resetMs = (window + 1) * windowMs;
  const res = await update(
    { pk: `RL#${bucket}#${key}`, sk: String(window) },
    { add: { n: 1 }, set: { ttl: epoch(resetMs) + 60 } },
    { returnNew: true }
  );
  return { count: res.Attributes.n, resetMs };
}

// Building blocks for the admin console and analytics (src/admin-store.js, src/metrics.js).
const internal = { send, queryAll, queryPrefix, update, updateExisting, putAll, deleteAll, batchGet, batchWrite, TABLE, epoch, nowIso, isConditionFailure, userKey, instKey, profileKey, installationRow, countRepos, userInstallations, installationRepoItems };

module.exports = {
  internal,
  client,
  closePool,
  ping,
  TRAFFIC_TABLES,
  PUBLIC_TABLES,
  upsertViews,
  upsertClones,
  upsertReferrers,
  upsertPopularPaths,
  upsertCommitActivity,
  upsertContributors,
  upsertStarStats,
  insertStarHistory,
  hasStarHistory,
  upsertIssuePrStats,
  getViews,
  getClones,
  getCommitActivity,
  getStarStats,
  getIssuePrStats,
  getReferrers,
  getPopularPaths,
  getContributors,
  upsertUser,
  getUser,
  createSession,
  getSessionUser,
  deleteSession,
  deleteExpiredSessions,
  deleteUser,
  upsertInstallation,
  getInstallation,
  listInstallationIds,
  installationCollectedTimes,
  installationsForUser,
  replaceInstallationRepos,
  deleteInstallation,
  markInstallationCollected,
  markCollecting,
  clearCollecting,
  markCancelled,
  isCancelled,
  clearCancelled,
  purgeRepos,
  visibleReposForUser,
  hasDataForUser,
  getProfile,
  replaceProfile,
  markProfileFetched,
  touchProfile,
  profileRepos,
  deleteProfile,
  pruneProfiles,
  getJob,
  startJob,
  setJobTotal,
  addJobDone,
  finishJob,
  runningJobs,
  hitRateLimit,
  mapLimit,
};
