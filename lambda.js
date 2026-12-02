/**
 * AWS Lambda entry points (see aws/template.yaml).
 *
 *   web     API Gateway (HTTP API) -> the Express app. The app runs on a local port inside the function and each
 *           request is forwarded to it, so Express behaves exactly as it does on a normal server (streaming,
 *           compression, cookies, binary bodies).
 *   worker  Background tasks from the web function and the schedules (src/tasks.js).
 *
 * Secrets (GitHub App key and client secret, lookup token) come from SSM Parameter Store, read once per cold start,
 * before any module reads its configuration.
 */

const http = require("http");

let secretsLoaded = null;

// SSM parameter (under SECRETS_PATH) -> environment variable. scripts/deploy.js writes these.
const SECRETS = {
  "github-app-private-key": "GITHUB_APP_PRIVATE_KEY",
  "github-app-client-secret": "GITHUB_APP_CLIENT_SECRET",
  "github-public-token": "GITHUB_PUBLIC_TOKEN",
};

function loadSecrets() {
  secretsLoaded ||= (async () => {
    const prefix = process.env.SECRETS_PATH;
    if (!prefix) return;
    const { SSMClient, GetParametersCommand } = require("@aws-sdk/client-ssm");
    const ssm = new SSMClient({});
    const res = await ssm.send(new GetParametersCommand({ Names: Object.keys(SECRETS).map((n) => prefix + n), WithDecryption: true }));
    for (const p of res.Parameters || []) process.env[SECRETS[p.Name.slice(prefix.length)]] = p.Value;
    if (res.InvalidParameters?.length) console.warn(`Secrets not set: ${res.InvalidParameters.join(", ")}`);
  })().catch((e) => {
    secretsLoaded = null; // try again on the next request
    throw e;
  });
  return secretsLoaded;
}

// ---------------------------------------------------------------------------
// Web
// ---------------------------------------------------------------------------

let local = null;

function startLocalServer() {
  local ||= (async () => {
    await loadSecrets();
    const { createApp, configWarnings } = require("./server");
    for (const w of configWarnings()) console.warn(`Warning: ${w}`);
    const server = http.createServer(createApp());
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: server.address().port, agent: new http.Agent({ keepAlive: true }) };
  })().catch((e) => {
    local = null;
    throw e;
  });
  return local;
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection"]);

/** Forward one API Gateway (payload v2) request to the local server and turn its answer into a Lambda response. */
function forward(event, { port, agent }) {
  const ctx = event.requestContext.http;
  const headers = { ...event.headers };
  if (Array.isArray(event.cookies) && event.cookies.length) headers.cookie = event.cookies.join("; ");
  // Only API Gateway's view of the client counts; anything the client put in X-Forwarded-For is dropped.
  headers["x-forwarded-for"] = ctx.sourceIp;
  headers["x-forwarded-proto"] = "https";
  const body = event.body == null ? null : Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8");
  delete headers["transfer-encoding"];
  if (body) headers["content-length"] = String(body.length);
  else delete headers["content-length"];
  const path = (event.rawPath || "/") + (event.rawQueryString ? `?${event.rawQueryString}` : "");

  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: ctx.method, path, headers, agent }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const out = {};
        let cookies = [];
        for (const [k, v] of Object.entries(res.headers)) {
          if (k === "set-cookie") cookies = v;
          else if (!HOP_BY_HOP.has(k)) out[k] = Array.isArray(v) ? v.join(", ") : v;
        }
        resolve({
          statusCode: res.statusCode,
          headers: out,
          cookies,
          body: Buffer.concat(chunks).toString("base64"),
          isBase64Encoded: true,
        });
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

exports.web = async (event) => {
  const res = await forward(event, await startLocalServer());
  // Buffered analytics: written by the first request after a quiet spell, then at most every 15 s per instance.
  await require("./src/metrics").flushIfDue();
  return res;
};

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

// Stop starting new work this long before the 15-minute limit; the rest continues in a fresh invocation.
const SAFETY_MS = 90 * 1000;

exports.worker = async (event, context) => {
  await loadSecrets();
  const tasks = require("./src/tasks");
  const shouldStop = () => (context && context.getRemainingTimeInMillis ? context.getRemainingTimeInMillis() < SAFETY_MS : false);
  console.log(`Task: ${JSON.stringify(event)}`);
  await tasks.run({ trigger: "schedule", ...event }, { shouldStop });
};

exports._test = { forward, loadSecrets, SECRETS };
