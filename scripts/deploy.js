/**
 * One-command AWS deploy:
 *   1. build .aws-build/ (app files + production dependencies + the charting library pre-compressed)
 *   2. store the secrets in SSM Parameter Store (SecureString) under /<stack>/
 *   3. sam deploy aws/template.yaml
 *   4. print the address and check that it answers
 *
 *     npm run deploy
 *
 * Settings come from the environment, falling back to .env: GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_APP_CLIENT_ID,
 * GITHUB_APP_CLIENT_SECRET, GITHUB_APP_PRIVATE_KEY (or _PATH), GITHUB_PUBLIC_TOKEN (no scopes), SOURCE_URL.
 * Optional: STACK_NAME (default repoledger), AWS_REGION (default: your AWS CLI default), DEPLOY_PUBLIC_URL (custom domain),
 * ADMIN_USER_IDS (admin console owners: GitHub user ids, comma-separated).
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { spawnSync } = require("child_process");
const dotenv = require("dotenv");

const ROOT = path.join(__dirname, "..");
const BUILD = path.join(ROOT, ".aws-build");
const STACK = process.env.STACK_NAME || "repoledger";

const fileEnv = fs.existsSync(path.join(ROOT, ".env")) ? dotenv.parse(fs.readFileSync(path.join(ROOT, ".env"))) : {};
const setting = (...names) => {
  for (const n of names) {
    const v = process.env[n] ?? fileEnv[n];
    if (v) return v;
  }
  return "";
};

function run(cmd, args, opts = {}) {
  console.log(`\n> ${cmd} ${args.join(" ")}`);
  // On Windows `sam` and `npm` are .cmd files, which only run through a shell.
  const win = process.platform === "win32";
  const r = win
    ? spawnSync([cmd, ...args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))].join(" "), { stdio: "inherit", shell: true, ...opts })
    : spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (r.status !== 0) {
    console.error(`\nFailed: ${cmd} exited with ${r.status ?? r.error?.message}`);
    process.exit(r.status || 1);
  }
}

function samCommand() {
  const probe = spawnSync("sam --version", { shell: true, stdio: "ignore" });
  if (probe.status === 0) return "sam";
  const win = "C:\\Program Files\\Amazon\\AWSSAMCLI\\bin\\sam.cmd";
  if (process.platform === "win32" && fs.existsSync(win)) return `"${win}"`;
  console.error("The AWS SAM CLI isn't installed: https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html");
  process.exit(1);
}

// ---- 1. Build ----

function build() {
  console.log("Building .aws-build/ ...");
  fs.rmSync(BUILD, { recursive: true, force: true });
  fs.mkdirSync(BUILD);
  for (const f of ["package.json", "package-lock.json", "server.js", "lambda.js"]) fs.copyFileSync(path.join(ROOT, f), path.join(BUILD, f));
  for (const d of ["src", "public"]) fs.cpSync(path.join(ROOT, d), path.join(BUILD, d), { recursive: true });
  run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: BUILD });

  // A Lambda response can't carry the 5 MB library raw, and compressing it per cold start is slow: do it now.
  const raw = fs.readFileSync(require.resolve("plotly.js-strict-dist-min/plotly-strict.min.js"));
  fs.mkdirSync(path.join(BUILD, "vendor"));
  fs.writeFileSync(
    path.join(BUILD, "vendor", "plotly.min.js.br"),
    zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } })
  );
  fs.writeFileSync(path.join(BUILD, "vendor", "plotly.min.js.gz"), zlib.gzipSync(raw, { level: 9 }));
}

// ---- 2. Secrets ----

async function storeSecrets(region) {
  const { SSMClient, PutParameterCommand } = require("@aws-sdk/client-ssm");
  const ssm = new SSMClient(region ? { region } : {});
  let privateKey = setting("GITHUB_APP_PRIVATE_KEY").replace(/\\n/g, "\n");
  if (!privateKey && setting("GITHUB_APP_PRIVATE_KEY_PATH")) privateKey = fs.readFileSync(setting("GITHUB_APP_PRIVATE_KEY_PATH"), "utf8");
  const secrets = {
    "github-app-private-key": privateKey,
    "github-app-client-secret": setting("GITHUB_APP_CLIENT_SECRET"),
    // Only a dedicated no-scope token: a personal token (GH_TOKEN) may have repo access and must not go to a server.
    "github-public-token": setting("GITHUB_PUBLIC_TOKEN"),
  };
  for (const [name, value] of Object.entries(secrets)) {
    const Name = `/${STACK}/${name}`;
    if (!value) {
      console.warn(`  ${Name}: no value in the environment or .env; leaving it as it is`);
      continue;
    }
    await ssm.send(new PutParameterCommand({ Name, Value: value, Type: "SecureString", Overwrite: true }));
    console.log(`  ${Name}: saved`);
  }
}

// ---- 3 + 4. Deploy and check ----

const SAFE = /^[\w.:/@+,-]*$/;

/** The commit being deployed, marked "-dirty" when there are uncommitted changes. */
function gitCommit() {
  const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  if (sha.status !== 0) return "";
  const dirty = spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
  return sha.stdout.trim().slice(0, 12) + (dirty ? "-dirty" : "");
}

function deploy(region) {
  const params = {
    GitHubAppId: setting("GITHUB_APP_ID"),
    GitHubAppSlug: setting("GITHUB_APP_SLUG"),
    GitHubAppClientId: setting("GITHUB_APP_CLIENT_ID"),
    SourceUrl: setting("SOURCE_URL"),
    PublicUrl: process.env.DEPLOY_PUBLIC_URL || "",
    AdminUserIds: setting("ADMIN_USER_IDS"),
    AppVersion: gitCommit(),
  };
  for (const [k, v] of Object.entries(params)) {
    if (!SAFE.test(v)) {
      console.error(`${k} has unexpected characters: ${v}`);
      process.exit(1);
    }
  }
  run(samCommand(), [
    "deploy",
    "--template-file", path.join("aws", "template.yaml"),
    "--stack-name", STACK,
    "--resolve-s3",
    "--capabilities", "CAPABILITY_IAM",
    "--no-fail-on-empty-changeset",
    // Empty values are left out (sam rejects "Name="); the template defaults every parameter to "".
    "--parameter-overrides", ...Object.entries(params).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`),
    ...(region ? ["--region", region] : []),
  ], { cwd: ROOT });
}

async function stackUrl(region) {
  const { CloudFormationClient, DescribeStacksCommand } = require("@aws-sdk/client-cloudformation");
  const cf = new CloudFormationClient(region ? { region } : {});
  const { Stacks } = await cf.send(new DescribeStacksCommand({ StackName: STACK }));
  return Stacks[0].Outputs.find((o) => o.OutputKey === "Url").OutputValue;
}

async function main() {
  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "";
  build();
  if (process.argv.includes("--build-only")) return;
  console.log(`\nStoring secrets in SSM Parameter Store under /${STACK}/ ...`);
  await storeSecrets(region);
  deploy(region);

  let url = null;
  try {
    url = await stackUrl(region);
  } catch (e) {
    console.warn(`Couldn't read the stack's address: ${e.message}`);
  }
  if (!url) return;
  console.log(`\nLive at: ${url}`);
  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(`${url}/readyz`);
      console.log(`Health check: ${res.status} ${await res.text()}`);
      if (res.ok) break;
    } catch (e) {
      console.log(`Health check: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  console.log(`\nGitHub App: its callback URL must include ${url}/auth/callback (Settings > Developer settings > GitHub Apps).`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
