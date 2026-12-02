/**
 * Site analytics and operational logs, kept in the same DynamoDB table.
 *
 *   M#<day>     H#<HH>            hourly counters (UTC): page views, requests, errors, latency buckets, sign-ins,
 *                                 lookups, collections, tasks
 *               P#<page>  R#<host>  B#<browser>  O#<os>  D#<device>  L#<language>  U#<login>  E#<route>
 *                                 daily breakdowns (pages, referrers, browsers, ..., API endpoints)
 *   VIS#<day>   <visitor id>      one anonymous visitor's day: views, seconds on site, entry page, last seen
 *   AU#<day>    <user id>         a signed-in user was active that day (daily / monthly active users)
 *   ERR#<day>   <time>#<rand>     a server error (kept 30 days)
 *   TASK#<day>  <time>#<rand>     a background task run (kept 30 days)
 *
 * Visitors are a random id the browser makes up and keeps in localStorage. No cookies, no IP addresses, nothing that
 * identifies a person. Counters are buffered in memory and written in batches (see flushIfDue), so a page request
 * doesn't wait on a database write.
 */

const crypto = require("crypto");
const db = require("./db");
const ua = require("./ua");

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const KEEP_COUNTERS_DAYS = 400;
const KEEP_VISITORS_DAYS = 100;
const KEEP_LOGS_DAYS = 30;
const ONLINE_MS = 75 * 1000;

// Request latency buckets (ms): b0 <= 50, b1 <= 100, ... b6 slower.
const LATENCY_BOUNDS = [50, 100, 250, 500, 1000, 2500, Infinity];

const PAGES = new Set(["landing", "dashboard", "onboarding", "profile", "how-it-works", "deploy"]);
const LOGIN_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const VID_RE = /^[a-f0-9]{32}$/;
const HOST_RE = /^(?=.{1,100}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const LANG_RE = /^[a-z]{2,3}(-[A-Z]{2})?$/;

const I = () => db.internal;
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const utcHour = (ms) => new Date(ms).toISOString().slice(11, 13);
const rand = () => crypto.randomBytes(3).toString("hex");

// ---------------------------------------------------------------------------
// Buffered counters
// ---------------------------------------------------------------------------

let buffer = new Map();
let lastFlush = Date.now();
let flushing = null;

/** Add to counters on item M#<day>/<sk>. */
function count(sk, attrs, ms = Date.now()) {
  const pk = `M#${utcDay(ms)}`;
  const key = `${pk}|${sk}`;
  let e = buffer.get(key);
  if (!e) buffer.set(key, (e = { pk, sk, add: {} }));
  for (const [a, n] of Object.entries(attrs)) if (n) e.add[a] = (e.add[a] || 0) + n;
}

/** Add to this hour's counters. */
const hour = (attrs, ms = Date.now()) => count(`H#${utcHour(ms)}`, attrs, ms);

/** Write everything buffered. Failures are dropped: analytics never break a request. */
function flush() {
  if (flushing) return flushing;
  lastFlush = Date.now();
  if (!buffer.size) return Promise.resolve();
  const items = [...buffer.values()].filter((e) => Object.keys(e.add).length);
  buffer = new Map();
  const ttl = I().epoch(Date.now() + KEEP_COUNTERS_DAYS * DAY);
  flushing = db
    .mapLimit(items, 8, (e) => I().update({ pk: e.pk, sk: e.sk }, { add: e.add, setIfMissing: { ttl } }).catch(() => {}))
    .then(() => {})
    .finally(() => (flushing = null));
  return flushing;
}

/** Flush when the buffer is older than `maxAgeMs` (the first request after a quiet spell flushes at once). */
function flushIfDue(maxAgeMs = 15 * 1000) {
  if (buffer.size && (Date.now() - lastFlush >= maxAgeMs || buffer.size > 300)) return flush();
  return Promise.resolve();
}

const pending = () => buffer.size;

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

/** One finished API or sign-in request. `route` is the matched route ("GET /api/data"), not the raw URL. */
function request({ route, status, ms }) {
  const b = LATENCY_BOUNDS.findIndex((x) => ms <= x);
  hour({ req: 1, ms: Math.round(ms), [`b${b}`]: 1, e4: status >= 400 && status < 500 ? 1 : 0, e5: status >= 500 ? 1 : 0, r429: status === 429 ? 1 : 0 });
  if (route) count(`E#${route}`, { n: 1, err: status >= 500 ? 1 : 0, ms: Math.round(ms) });
}

/** Named events: signin, signup, signin_fail, signin_blocked, lk_start, lk_done, lk_nf, lk_err, col_ok, ... */
const event = (name, n = 1) => hour({ [name]: n });

const cleanPage = (p) => (PAGES.has(p) ? p : null);

function cleanHost(ref) {
  if (typeof ref !== "string" || !ref) return null;
  let host = ref.toLowerCase();
  try {
    host = new URL(ref).hostname.toLowerCase();
  } catch {
    /* already a host name */
  }
  host = host.replace(/^www\./, "");
  return HOST_RE.test(host) ? host : null;
}

/**
 * A beacon from a page: { vid, event: "view" | "beat" | "leave", page, login?, ref?, lang?, first?, secs? }.
 * Returns false when it was ignored (bots, bad input).
 */
async function beacon(body, { userAgent, signedIn = false, selfHost = null }) {
  if (!body || typeof body !== "object" || ua.isBot(userAgent)) return false;
  const vid = typeof body.vid === "string" && VID_RE.test(body.vid) ? body.vid : null;
  const page = cleanPage(body.page);
  if (!vid || !page || !["view", "beat", "leave"].includes(body.event)) return false;
  const now = Date.now();
  const key = { pk: `VIS#${utcDay(now)}`, sk: vid };
  const device = ua.parse(userAgent);
  let ref = cleanHost(body.ref);
  if (ref && selfHost && ref === selfHost) ref = null;
  const lang = typeof body.lang === "string" && LANG_RE.test(body.lang) ? body.lang : null;
  const login = page === "profile" && typeof body.login === "string" && LOGIN_RE.test(body.login) ? body.login.toLowerCase() : null;
  const setIfMissing = {
    first_seen: now,
    entry: page,
    ref,
    lang,
    browser: device.browser,
    os: device.os,
    device: device.device,
    new_visitor: !!body.first,
    ttl: I().epoch(now + KEEP_VISITORS_DAYS * DAY),
  };

  if (body.event === "view") {
    hour({ pv: 1 }, now);
    count(`P#${page}`, { n: 1 }, now);
    if (login) count(`U#${login}`, { n: 1 }, now);
    const res = await I().update(
      key,
      { add: { views: 1 }, set: { last_seen: now, page, signed_in: !!signedIn, left: false }, setIfMissing },
      { returnNew: true }
    );
    if (res.Attributes && res.Attributes.views === 1) {
      // First page of this visitor's day: count who they are once, not per page.
      hour({ visitors: 1, new_visitors: body.first ? 1 : 0 }, now);
      count(`B#${device.browser}`, { n: 1 }, now);
      count(`O#${device.os}`, { n: 1 }, now);
      count(`D#${device.device}`, { n: 1 }, now);
      if (lang) count(`L#${lang}`, { n: 1 }, now);
      if (ref) count(`R#${ref}`, { n: 1 }, now);
    }
    return true;
  }

  const secs = Math.max(0, Math.min(60, Math.round(Number(body.secs) || 0)));
  await I().update(key, { add: { secs }, set: { last_seen: now, page, left: body.event === "leave" }, setIfMissing });
  return true;
}

const activeSeen = new Set();

/** A signed-in user did something today (daily/monthly active users, "last active" in the admin console). */
async function markActive(userId) {
  const now = Date.now();
  const day = utcDay(now);
  const k = `${day}:${userId}`;
  if (activeSeen.has(k)) return;
  if (activeSeen.size > 50000) activeSeen.clear();
  activeSeen.add(k);
  try {
    await Promise.all([
      I().update({ pk: `AU#${day}`, sk: String(userId) }, { setIfMissing: { at: now, ttl: I().epoch(now + KEEP_COUNTERS_DAYS * DAY) } }),
      I().updateExisting({ pk: I().userKey(userId), sk: "META" }, { set: { last_active_at: new Date(now).toISOString() } }),
    ]);
  } catch {
    activeSeen.delete(k);
  }
}

/** Keep a server error for the admin console's Errors page. Never throws. */
async function recordError(source, where, err, extra = {}) {
  try {
    const now = Date.now();
    const message = String((err && err.message) || err || "Unknown error").slice(0, 500);
    const stack = err && err.stack ? String(err.stack).split("\n").slice(0, 8).join("\n").slice(0, 2000) : null;
    await I().send(
      new (require("@aws-sdk/lib-dynamodb").PutCommand)({
        TableName: I().TABLE(),
        Item: {
          pk: `ERR#${utcDay(now)}`,
          sk: `${new Date(now).toISOString()}#${rand()}`,
          source,
          where: String(where || "").slice(0, 200),
          message,
          stack,
          ...extra,
          ttl: I().epoch(now + KEEP_LOGS_DAYS * DAY),
        },
      })
    );
  } catch {
    /* the database may be what failed */
  }
}

/** Keep a background task run for the Jobs page. Never throws. */
async function recordTask({ type, trigger, ok, ms, detail = null, error = null }) {
  event(ok ? "task_ok" : "task_fail");
  try {
    const now = Date.now();
    await I().send(
      new (require("@aws-sdk/lib-dynamodb").PutCommand)({
        TableName: I().TABLE(),
        Item: {
          pk: `TASK#${utcDay(now)}`,
          sk: `${new Date(now).toISOString()}#${rand()}`,
          type,
          trigger: trigger || "system",
          ok: !!ok,
          ms: Math.round(ms),
          detail: detail ? String(detail).slice(0, 300) : null,
          error: error ? String(error).slice(0, 500) : null,
          ttl: I().epoch(now + KEEP_LOGS_DAYS * DAY),
        },
      })
    );
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const dayPartition = (pk) => I().queryAll({ KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": pk } });

/** Fetch whole day partitions for each UTC day, in parallel. Returns Map(day -> items). */
async function days(prefix, list) {
  const out = await db.mapLimit(list, 24, (d) => dayPartition(`${prefix}${d}`));
  return new Map(list.map((d, i) => [d, out[i]]));
}

/** UTC days from `fromMs` to `toMs`, inclusive. */
function utcDays(fromMs, toMs) {
  const list = [];
  for (let t = Date.parse(`${utcDay(fromMs)}T00:00:00Z`); t <= toMs; t += DAY) list.push(utcDay(t));
  return list;
}

/** Newest log entries (errors or tasks) of the last `n` days, newest first. */
async function recentLogs(prefix, n, limit = 500) {
  const now = Date.now();
  const list = utcDays(now - (n - 1) * DAY, now).reverse();
  const byDay = await days(prefix, list);
  const rows = [];
  for (const d of list) {
    for (const it of byDay.get(d).sort((a, b) => (a.sk < b.sk ? 1 : -1))) {
      rows.push({ at: it.sk.split("#")[0], ...it, pk: undefined, sk: undefined, ttl: undefined, id: it.sk });
      if (rows.length >= limit) return rows;
    }
  }
  return rows;
}

const listErrors = (n = 7, limit = 500) => recentLogs("ERR#", n, limit);
const listTasks = (n = 7, limit = 300) => recentLogs("TASK#", n, limit);

// ---- time zones ----

function validTz(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

const fmtCache = new Map();
function localParts(ms, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", weekday: "short" });
    fmtCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, weekday: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday) };
}

/** The date string `n` days before `date` (YYYY-MM-DD). */
function minusDays(date, n) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
}

const HOUR_FIELDS = ["pv", "visitors", "new_visitors", "req", "ms", "e4", "e5", "r429", "signin", "signup", "signin_fail", "signin_blocked", "lk_start", "lk_done", "lk_nf", "lk_err", "col_ok", "col_fail", "col_repos", "col_ms", "task_ok", "task_fail", ...LATENCY_BOUNDS.map((_, i) => `b${i}`)];

const zero = () => Object.fromEntries(HOUR_FIELDS.map((f) => [f, 0]));
function addInto(acc, it) {
  for (const f of HOUR_FIELDS) acc[f] += Number(it[f] || 0);
}

/** Approximate percentile (ms upper bound of the bucket it falls in) from latency buckets. */
function percentile(acc, p) {
  const total = LATENCY_BOUNDS.reduce((s, _, i) => s + acc[`b${i}`], 0);
  if (!total) return null;
  let run = 0;
  for (let i = 0; i < LATENCY_BOUNDS.length; i++) {
    run += acc[`b${i}`];
    if (run / total >= p) return Number.isFinite(LATENCY_BOUNDS[i]) ? LATENCY_BOUNDS[i] : 5000;
  }
  return null;
}

function summarise(acc, visitors, users) {
  const vis = visitors.length;
  const secs = visitors.reduce((s, v) => s + Number(v.secs || 0), 0);
  const bounces = visitors.filter((v) => Number(v.views || 0) <= 1 && Number(v.secs || 0) < 15).length;
  return {
    visitors: vis,
    new_visitors: visitors.filter((v) => v.new_visitor).length,
    page_views: acc.pv,
    avg_secs: vis ? Math.round(secs / vis) : 0,
    bounce_rate: vis ? bounces / vis : null,
    signins: acc.signin,
    signups: acc.signup,
    signin_fail: acc.signin_fail + acc.signin_blocked,
    lookups: acc.lk_start,
    lookups_done: acc.lk_done,
    lookups_failed: acc.lk_err + acc.lk_nf,
    collections_ok: acc.col_ok,
    collections_failed: acc.col_fail,
    repos_collected: acc.col_repos,
    requests: acc.req,
    errors_4xx: acc.e4,
    errors_5xx: acc.e5,
    rate_limited: acc.r429,
    error_rate: acc.req ? acc.e5 / acc.req : null,
    avg_ms: acc.req ? Math.round(acc.ms / acc.req) : null,
    p50_ms: percentile(acc, 0.5),
    p95_ms: percentile(acc, 0.95),
    tasks_ok: acc.task_ok,
    tasks_failed: acc.task_fail,
    active_users: users,
  };
}

function topList(items, prefix, limit = 10) {
  const totals = new Map();
  for (const it of items) {
    if (!it.sk.startsWith(prefix)) continue;
    const k = it.sk.slice(prefix.length);
    totals.set(k, (totals.get(k) || 0) + Number(it.n || 0));
  }
  return [...totals].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || (a.name < b.name ? -1 : 1)).slice(0, limit);
}

function endpoints(items) {
  const totals = new Map();
  for (const it of items) {
    if (!it.sk.startsWith("E#")) continue;
    const k = it.sk.slice(2);
    const t = totals.get(k) || { route: k, n: 0, err: 0, ms: 0 };
    t.n += Number(it.n || 0);
    t.err += Number(it.err || 0);
    t.ms += Number(it.ms || 0);
    totals.set(k, t);
  }
  return [...totals.values()].map((t) => ({ route: t.route, requests: t.n, errors: t.err, avg_ms: t.n ? Math.round(t.ms / t.n) : null })).sort((a, b) => b.requests - a.requests);
}

const RANGES = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 };

/**
 * Everything the Analytics page shows for a range ("24h", "7d", "30d", "90d") in the viewer's time zone.
 * 24h is bucketed by hour, the rest by local day. Totals come with the previous period's, for comparison.
 */
async function analytics(range, tzRaw, { users = [] } = {}) {
  const tz = validTz(tzRaw || "UTC");
  const n = RANGES[range] ? RANGES[range] : 7;
  range = RANGES[range] ? range : "7d";
  const now = Date.now();
  const hourly = range === "24h";

  // Buckets: [key, ...] for the current and the previous period.
  let current;
  let previous;
  let bucketOf; // ms -> bucket key
  if (hourly) {
    const top = Math.floor(now / HOUR) * HOUR;
    current = Array.from({ length: 24 }, (_, i) => new Date(top - (23 - i) * HOUR).toISOString());
    previous = Array.from({ length: 24 }, (_, i) => new Date(top - (47 - i) * HOUR).toISOString());
    bucketOf = (ms) => new Date(Math.floor(ms / HOUR) * HOUR).toISOString();
  } else {
    const today = localParts(now, tz).date;
    current = Array.from({ length: n }, (_, i) => minusDays(today, n - 1 - i));
    previous = Array.from({ length: n }, (_, i) => minusDays(today, 2 * n - 1 - i));
    bucketOf = (ms) => localParts(ms, tz).date;
  }
  const curSet = new Set(current);
  const prevSet = new Set(previous);
  const span = hourly ? 2 * DAY + HOUR : (2 * n + 1) * DAY;
  const dayList = utcDays(now - span, now);
  const curDays = utcDays(now - (hourly ? DAY : n * DAY), now);
  const auDays = utcDays(now - Math.max(n, 30) * DAY, now);

  const [metrics, visits, active] = await Promise.all([days("M#", dayList), days("VIS#", dayList), days("AU#", auDays)]);

  // Hourly counters
  const series = new Map(current.map((k) => [k, { t: k, ...zero(), dau: 0 }]));
  const curAcc = zero();
  const prevAcc = zero();
  const heat = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const [d, items] of metrics) {
    for (const it of items) {
      if (!it.sk.startsWith("H#")) continue;
      const ms = Date.parse(`${d}T${it.sk.slice(2)}:00:00Z`);
      const b = bucketOf(ms);
      if (curSet.has(b)) {
        addInto(series.get(b), it);
        addInto(curAcc, it);
        const lp = localParts(ms, tz);
        heat[lp.weekday][lp.hour] += Number(it.pv || 0);
      } else if (prevSet.has(b)) addInto(prevAcc, it);
    }
  }

  // Visitors (bucketed by when they arrived)
  const curVisitors = [];
  const prevVisitors = [];
  const perBucket = new Map();
  for (const items of visits.values()) {
    for (const v of items) {
      const b = bucketOf(Number(v.first_seen || v.last_seen || 0));
      if (curSet.has(b)) {
        curVisitors.push(v);
        const s = perBucket.get(b) || { all: new Set(), fresh: 0 };
        if (!s.all.has(v.sk) && v.new_visitor) s.fresh++;
        s.all.add(v.sk);
        perBucket.set(b, s);
      } else if (prevSet.has(b)) prevVisitors.push(v);
    }
  }
  const uniq = (list) => {
    const m = new Map();
    for (const v of list) {
      const e = m.get(v.sk);
      if (!e) m.set(v.sk, { ...v });
      else {
        e.views = Number(e.views || 0) + Number(v.views || 0);
        e.secs = Number(e.secs || 0) + Number(v.secs || 0);
        e.new_visitor = e.new_visitor || v.new_visitor;
      }
    }
    return [...m.values()];
  };

  // Active users
  const dauBy = new Map();
  const usersIn = (fromMs) => {
    const s = new Set();
    for (const items of active.values()) for (const it of items) if (Number(it.at || 0) >= fromMs) s.add(it.sk);
    return s.size;
  };
  for (const items of active.values()) {
    for (const it of items) {
      const b = bucketOf(Number(it.at || 0));
      if (!curSet.has(b)) continue;
      const s = dauBy.get(b) || new Set();
      s.add(it.sk);
      dauBy.set(b, s);
    }
  }
  const curUsersSet = new Set();
  for (const s of dauBy.values()) for (const u of s) curUsersSet.add(u);

  for (const [k, row] of series) {
    const vs = perBucket.get(k);
    row.visitors = vs ? vs.all.size : 0;
    row.new_visitors = vs ? vs.fresh : 0;
    row.dau = dauBy.get(k) ? dauBy.get(k).size : 0;
    row.avg_ms = row.req ? Math.round(row.ms / row.req) : null;
    row.p95_ms = percentile(row, 0.95);
  }

  // Breakdowns over the current period's UTC days
  const breakdown = [];
  for (const d of curDays) breakdown.push(...(metrics.get(d) || []));

  // Users: total over time, from when each signed up
  const created = users.map((u) => Date.parse(u.created_at || 0)).filter(Number.isFinite).sort((a, b) => a - b);
  const userSeries = current.map((k) => {
    const end = hourly ? Date.parse(k) + HOUR : Date.parse(`${k}T23:59:59Z`);
    return created.filter((t) => t <= end).length;
  });

  const curUniq = uniq(curVisitors);
  const prevUniq = uniq(prevVisitors);
  return {
    range,
    tz,
    bucket: hourly ? "hour" : "day",
    generated_at: new Date(now).toISOString(),
    totals: summarise(curAcc, curUniq, curUsersSet.size),
    previous: summarise(prevAcc, prevUniq, null),
    series: [...series.values()].map((r, i) => ({
      t: r.t,
      page_views: r.pv,
      visitors: r.visitors,
      new_visitors: r.new_visitors,
      requests: r.req,
      errors_4xx: r.e4,
      errors_5xx: r.e5,
      rate_limited: r.r429,
      avg_ms: r.avg_ms,
      p95_ms: r.p95_ms,
      signins: r.signin,
      signups: r.signup,
      lookups: r.lk_start,
      lookups_failed: r.lk_err + r.lk_nf,
      collections_ok: r.col_ok,
      collections_failed: r.col_fail,
      repos_collected: r.col_repos,
      active_users: r.dau,
      total_users: userSeries[i],
    })),
    active: { dau: usersIn(now - DAY), wau: usersIn(now - 7 * DAY), mau: usersIn(now - 30 * DAY) },
    users: { total: users.length, new_in_range: created.filter((t) => t >= Date.parse(hourly ? current[0] : `${current[0]}T00:00:00Z`)).length },
    heatmap: heat,
    pages: topList(breakdown, "P#", 20),
    referrers: topList(breakdown, "R#"),
    browsers: topList(breakdown, "B#"),
    os: topList(breakdown, "O#"),
    devices: topList(breakdown, "D#"),
    languages: topList(breakdown, "L#"),
    profiles: topList(breakdown, "U#"),
    endpoints: endpoints(breakdown),
    entry_pages: (() => {
      const m = new Map();
      for (const v of curUniq) m.set(v.entry || "unknown", (m.get(v.entry || "unknown") || 0) + 1);
      return [...m].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
    })(),
  };
}

/** Who is on the site right now (last beat within 75 seconds), and today's totals so far. */
async function live() {
  const now = Date.now();
  const list = [utcDay(now)];
  if (utcDay(now - ONLINE_MS) !== list[0]) list.push(utcDay(now - ONLINE_MS));
  const byDay = await days("VIS#", list);
  const metricsToday = await dayPartition(`M#${utcDay(now)}`);
  const online = [];
  for (const items of byDay.values()) {
    for (const v of items) {
      if (Number(v.last_seen || 0) < now - ONLINE_MS || v.left) continue;
      online.push({
        page: v.page,
        entry: v.entry,
        device: v.device,
        browser: v.browser,
        os: v.os,
        signed_in: !!v.signed_in,
        views: Number(v.views || 0),
        secs: Number(v.secs || 0),
        since: Number(v.first_seen || now),
        last_seen: Number(v.last_seen || now),
        ref: v.ref || null,
      });
    }
  }
  online.sort((a, b) => b.last_seen - a.last_seen);
  const today = zero();
  for (const it of metricsToday) if (it.sk.startsWith("H#")) addInto(today, it);
  const thisHour = metricsToday.find((it) => it.sk === `H#${utcHour(now)}`) || {};
  return {
    at: new Date(now).toISOString(),
    online: online.length,
    visitors: online,
    pages: topList(online.map((v) => ({ sk: `P#${v.page}`, n: 1 })), "P#"),
    today: { page_views: today.pv, visitors: (byDay.get(utcDay(now)) || []).length, requests: today.req, errors_5xx: today.e5, signins: today.signin, lookups: today.lk_start },
    this_hour: { page_views: Number(thisHour.pv || 0), requests: Number(thisHour.req || 0) },
  };
}

module.exports = {
  LATENCY_BOUNDS,
  count,
  hour,
  event,
  request,
  beacon,
  markActive,
  recordError,
  recordTask,
  flush,
  flushIfDue,
  pending,
  analytics,
  live,
  listErrors,
  listTasks,
  cleanHost,
  _test: { localParts, minusDays, percentile, utcDays },
};
