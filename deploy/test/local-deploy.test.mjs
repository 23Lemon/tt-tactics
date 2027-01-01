import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  CATEGORIES,
  KNOWN_COMPATIBLE_CONFIG_CHANGES,
  checkRollbackCompatibility,
  classifyPath,
  matchKnownCompatibleConfigChange,
  planDeploy,
} from "../local/classifier.mjs"
import { runCli } from "../local/cli.mjs"
import {
  loadDeployConfig,
  OFFICIAL_CI_API_BASE_URL,
  OFFICIAL_GITHUB_REPO,
  OFFICIAL_REPO_URL,
  OFFICIAL_WORKFLOW_FILE,
} from "../local/config.mjs"
import { findPairedRollbackTarget, readLocalHistory, sanitizeErrorSummary } from "../local/history.mjs"
import {
  diffFileEntriesInCache,
  diffFilesInCache,
  ensureOfficialGitCache,
  parseRawDiffZ,
  resolveCommitInCache,
} from "../local/git-ci.mjs"

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)))
const REAL_SWITCH_SCRIPT = path.join(REPO_ROOT, "deploy", "scripts", "switch-web-release.sh")
const REAL_COMMAND_LAUNCHER = path.join(REPO_ROOT, "deploy", "local", "TT-Tactics-Deploy.command")

function makeTempDir(prefix = "tt deploy test ") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content, "utf8")
}

function createFakeServerEnv(baseDir) {
  const remoteRoot = path.join(baseDir, "srv space", "tt-tactics")
  const fakeBinDir = path.join(baseDir, "fake bin")
  const stateDir = path.join(baseDir, "fake state")
  fs.mkdirSync(path.join(remoteRoot, "app"), { recursive: true })
  fs.mkdirSync(path.join(remoteRoot, "releases", "web"), { recursive: true })
  fs.mkdirSync(path.join(remoteRoot, "data"), { recursive: true })
  fs.mkdirSync(path.join(remoteRoot, "backups"), { recursive: true })
  fs.mkdirSync(path.join(remoteRoot, "env"), { recursive: true })
  fs.mkdirSync(path.join(remoteRoot, "logs"), { recursive: true })
  fs.mkdirSync(fakeBinDir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })

  // Create a real SQLite DB with core tables + a real revocation ledger file
  const dbPath = path.join(remoteRoot, "data", "tt-tactics.sqlite")
  const ledgerPath = path.join(remoteRoot, "data", "revocation-ledger.sqlite")
  execFileSync("sqlite3", [
    dbPath,
    "PRAGMA journal_mode=WAL; CREATE TABLE routines (id TEXT PRIMARY KEY); CREATE TABLE player_preferences (id TEXT PRIMARY KEY); INSERT INTO routines VALUES ('r1');",
  ])
  execFileSync("sqlite3", [
    ledgerPath,
    "CREATE TABLE revocations (id TEXT PRIMARY KEY); INSERT INTO revocations VALUES ('rev1');",
  ])
  fs.writeFileSync(path.join(remoteRoot, "env", "server.env"), "PORT=3001\n", { mode: 0o600 })

  const stateFile = path.join(stateDir, "docker-state.json")
  const logFile = path.join(stateDir, "invocations.log")
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      containerImage: "",
      containerStatus: "running",
      containerHealth: "healthy",
      containerUser: "1007:1007",
      containerPort: "3001",
      images: [],
      diskFreeMb: 4096,
      loopbackHealthOk: true,
      sudoAllowed: true,
      corruptUpload: false,
      failWebSwitch: false,
      failMigrate: false,
      failDockerBuild: false,
      failHealthAfterSwitch: false,
      failSqliteBackup: false,
      dropSshAfterSwitch: false,
      sshDropped: false,
      driftContainerAfterLockTo: "",
    }),
  )
  fs.writeFileSync(logFile, "")

  // Fake sha256sum
  const sha256Bin = path.join(fakeBinDir, "sha256sum")
  fs.writeFileSync(
    sha256Bin,
    `#!/usr/bin/env sh
set -eu
CORRUPT="$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(s.corruptUpload?"1":"0")' ${JSON.stringify(stateFile)})"
if [ "$CORRUPT" = "1" ]; then
  echo "0000000000000000000000000000000000000000000000000000000000000000  $1"
  exit 0
fi
exec shasum -a 256 "$@"
`,
    { mode: 0o755 },
  )

  // Fake sqlite3 wrapper (delegates to real /usr/bin/sqlite3, or fails on demand to test pipe exit-code handling & hot-backup failure)
  const sqliteBin = path.join(fakeBinDir, "sqlite3")
  fs.writeFileSync(
    sqliteBin,
    `#!/usr/bin/env sh
set -eu
FAIL_BK="$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(s.failSqliteBackup?"1":"0")' ${JSON.stringify(stateFile)})"
if [ "$FAIL_BK" = "1" ]; then
  echo "database disk image is malformed" >&2
  exit 11
fi
exec /usr/bin/sqlite3 "$@"
`,
    { mode: 0o755 },
  )

  // Fake df
  const dfBin = path.join(fakeBinDir, "df")
  fs.writeFileSync(
    dfBin,
    `#!/usr/bin/env sh
FREE_MB="$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(s.diskFreeMb)' ${JSON.stringify(stateFile)})"
echo "Filesystem 1048576-blocks Used Available Capacity Mounted on"
echo "/dev/vda1 40960 10000 \${FREE_MB} 25% /"
`,
    { mode: 0o755 },
  )

  // Fake curl
  const curlBin = path.join(fakeBinDir, "curl")
  fs.writeFileSync(
    curlBin,
    `#!/usr/bin/env sh
OK="$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(s.loopbackHealthOk?"1":"0")' ${JSON.stringify(stateFile)})"
if [ "$OK" = "1" ]; then
  echo '{"status":"ok"}'
  exit 0
fi
exit 22
`,
    { mode: 0o755 },
  )

  // Fake sudo
  const sudoBin = path.join(fakeBinDir, "sudo")
  fs.writeFileSync(
    sudoBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const statePath = ${JSON.stringify(stateFile)};
const logPath = ${JSON.stringify(logFile)};
const args = process.argv.slice(2);
fs.appendFileSync(logPath, "sudo " + JSON.stringify(args) + "\\n");
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (args[0] !== "-n") {
  console.error("sudo must be called with -n");
  process.exit(1);
}
if (!state.sudoAllowed) {
  console.error("sudo: a password is required");
  process.exit(1);
}
const rest = args.slice(1);
if (rest[0] === "true") process.exit(0);
if (state.failWebSwitch && rest.some((a) => String(a).includes("switch-web-release.sh"))) {
  console.error("Simulated web switch failure");
  process.exit(1);
}
try {
  execFileSync(rest[0], rest.slice(1), { stdio: "inherit", env: process.env });
} catch (err) {
  process.exit(err.status || 1);
}
`,
    { mode: 0o755 },
  )

  // Fake docker
  const dockerBin = path.join(fakeBinDir, "docker")
  fs.writeFileSync(
    dockerBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const statePath = ${JSON.stringify(stateFile)};
const logPath = ${JSON.stringify(logFile)};
const args = process.argv.slice(2);
fs.appendFileSync(logPath, "docker " + JSON.stringify(args) + " env=" + JSON.stringify({
  TT_SERVER_IMAGE: process.env.TT_SERVER_IMAGE || null,
  APP_UID: process.env.APP_UID || null,
  APP_GID: process.env.APP_GID || null,
}) + "\\n");

const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

if (args[0] === "inspect") {
  const fmtIdx = args.indexOf("--format");
  const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : "";
  if (fmt.includes(".Config.Image")) console.log(state.containerImage);
  else if (fmt.includes(".State.Status")) console.log(state.containerStatus);
  else if (fmt.includes(".State.Health")) console.log(state.containerHealth);
  else if (fmt.includes(".Config.User")) console.log(state.containerUser);
  else if (fmt.includes(".Config.Env")) console.log("PORT=" + state.containerPort);
  process.exit(0);
}

if (args[0] === "exec") {
  const uid = String(state.containerUser || "").split(":")[0] || "";
  const gid = String(state.containerUser || "").split(":")[1] || "";
  if (args.includes("-u")) console.log(uid);
  else if (args.includes("-g")) console.log(gid);
  process.exit(0);
}

if (args[0] === "images") {
  for (const img of state.images) console.log(img);
  process.exit(0);
}

if (args[0] === "build") {
  if (state.failDockerBuild) {
    console.error("Simulated docker build failure");
    process.exit(1);
  }
  const tIdx = args.indexOf("-t");
  const tag = tIdx >= 0 ? args[tIdx + 1] : "";
  if (tag && !state.images.includes(tag)) {
    state.images.push(tag);
    save();
  }
  console.log("Built " + tag);
  process.exit(0);
}

if (args[0] === "compose") {
  if (args.includes("run") && args.includes("scripts/migrate.mjs")) {
    if (state.failMigrate) {
      console.error("Simulated migration failure");
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, journalMode: "wal", integrity: "ok", tableCount: 8, hasMailQuotaTables: true }));
    process.exit(0);
  }
  if (args.includes("up")) {
    const img = process.env.TT_SERVER_IMAGE;
    if (!img) {
      console.error("Missing TT_SERVER_IMAGE");
      process.exit(1);
    }
    state.containerImage = img;
    state.containerStatus = "running";
    state.containerHealth = state.failHealthAfterSwitch ? "unhealthy" : "healthy";
    if (process.env.APP_UID && process.env.APP_GID) {
      state.containerUser = process.env.APP_UID + ":" + process.env.APP_GID;
    }
    if (state.dropSshAfterSwitch) {
      state.sshDropped = true;
    }
    save();
    process.exit(0);
  }
}

console.error("Unhandled fake docker args:", args);
process.exit(1);
`,
    { mode: 0o755 },
  )

  // Fake ssh binary
  const sshBin = path.join(fakeBinDir, "ssh")
  fs.writeFileSync(
    sshBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const statePath = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
let i = 0;
while (i < args.length) {
  if (args[i] === "-o") {
    i += 2;
  } else {
    break;
  }
}
const host = args[i];
const remoteCmd = args.slice(i + 1).join(" ");
if (!host || !remoteCmd) {
  console.error("Invalid ssh invocation");
  process.exit(255);
}
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (state.sshDropped) {
  console.error("ssh: connect to host 203.0.113.99 port 22: Network is unreachable");
  process.exit(255);
}
const env = {
  ...process.env,
  PATH: ${JSON.stringify(fakeBinDir)} + ":" + (process.env.PATH || "/usr/bin:/bin"),
};
const res = spawnSync("sh", ["-c", remoteCmd], {
  stdio: "inherit",
  env,
});
// Optional test hook: simulate concurrent state drift immediately after lock acquisition
if (res.status === 0) {
  const after = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (after.driftContainerAfterLockTo && fs.existsSync(${JSON.stringify(path.join(remoteRoot, "logs", ".tt-deploy.lock"))})) {
    after.containerImage = after.driftContainerAfterLockTo;
    after.driftContainerAfterLockTo = "";
    fs.writeFileSync(statePath, JSON.stringify(after, null, 2));
  }
}
process.exit(res.status === null ? 1 : res.status);
`,
    { mode: 0o755 },
  )

  return {
    remoteRoot,
    fakeBinDir,
    sshBin,
    stateFile,
    logFile,
    readState: () => JSON.parse(fs.readFileSync(stateFile, "utf8")),
    updateState: (patch) => {
      const cur = JSON.parse(fs.readFileSync(stateFile, "utf8"))
      fs.writeFileSync(stateFile, JSON.stringify({ ...cur, ...patch }, null, 2))
    },
    readLogs: () => fs.readFileSync(logFile, "utf8"),
    clearLogs: () => fs.writeFileSync(logFile, ""),
  }
}

function createFakeOfficialRepo(baseDir) {
  const bareDir = path.join(baseDir, "official bare.git")
  const workDir = path.join(baseDir, "author worktree")
  fs.mkdirSync(bareDir, { recursive: true })
  fs.mkdirSync(workDir, { recursive: true })
  runGit(bareDir, ["init", "--bare"])
  runGit(workDir, ["init", "-b", "main"])

  writeRel(workDir, "package.json", JSON.stringify({ name: "tt-test", version: "0.1.0" }) + "\n")
  writeRel(workDir, "web/index.html", "<!doctype html><html><body>v1</body></html>\n")
  writeRel(workDir, "web/src/main.jsx", "export const v = 1;\n")
  writeRel(workDir, "app/globals.css", "body { color: #111; }\n")
  writeRel(workDir, "app/court.jsx", "export function NumberBadge() { return null }\n")
  writeRel(workDir, "lib/table-tennis/catalog.mjs", "export const VERSION = 1;\n")
  writeRel(workDir, "server/package.json", JSON.stringify({ name: "tt-server", version: "0.1.0" }) + "\n")
  writeRel(workDir, "server/Dockerfile", "FROM node:22-bookworm-slim\n")
  writeRel(workDir, "server/src/index.mjs", "export const serverVersion = 1;\n")
  writeRel(workDir, "deploy/docker-compose.yml", "services:\n  tt-tactics-api:\n    image: ${TT_SERVER_IMAGE}\n")
  writeRel(workDir, "deploy/scripts/switch-web-release.sh", fs.readFileSync(REAL_SWITCH_SCRIPT, "utf8"))
  writeRel(workDir, "README.md", "# v1\n")

  runGit(workDir, ["add", "."])
  runGit(workDir, ["commit", "-m", "chore: initial baseline"])
  runGit(workDir, ["remote", "add", "origin", bareDir])
  runGit(workDir, ["push", "origin", "main"])
  const v1Full = runGit(workDir, ["rev-parse", "HEAD"])

  return {
    bareDir,
    workDir,
    v1Full,
    v1Short: v1Full.slice(0, 7),
    commitFiles(files, message) {
      for (const [rel, content] of Object.entries(files)) {
        writeRel(workDir, rel, content)
      }
      runGit(workDir, ["add", "."])
      runGit(workDir, ["commit", "-m", message])
      runGit(workDir, ["push", "origin", "main"])
      const full = runGit(workDir, ["rev-parse", "HEAD"])
      return { full, short: full.slice(0, 7) }
    },
  }
}

function seedRemoteInitialRelease(fakeServer, repo, initialSha) {
  const shortSha = initialSha.slice(0, 7)
  const appDir = path.join(fakeServer.remoteRoot, "app", shortSha)
  fs.mkdirSync(appDir, { recursive: true })
  const tarBuf = execFileSync("git", ["archive", "--format=tar", initialSha, "deploy", "server", "lib"], {
    cwd: repo.bareDir,
    maxBuffer: 50 * 1024 * 1024,
  })
  execFileSync("tar", ["-xf", "-", "-C", appDir], { input: tarBuf, maxBuffer: 50 * 1024 * 1024 })

  const stageDir = path.join(fakeServer.remoteRoot, "_seed_web")
  fs.mkdirSync(path.join(stageDir, "web-assets"), { recursive: true })
  fs.writeFileSync(stageDir + "/index.html", '<!doctype html><script src="./web-assets/app.js"></script>\n')
  fs.writeFileSync(stageDir + "/sw.js", "// sw v1\n")
  fs.writeFileSync(stageDir + "/web-assets/app.js", "console.log('v1');\n")
  fs.writeFileSync(
    stageDir + "/build-meta.json",
    JSON.stringify({ version: shortSha, gitSha: initialSha.slice(0, 12), buildHash: "seedhash01" }, null, 2),
  )
  execFileSync("sh", [REAL_SWITCH_SCRIPT, "deploy", stageDir, shortSha], {
    env: {
      ...process.env,
      TT_WEB_LINK: path.join(fakeServer.remoteRoot, "web"),
      TT_WEB_RELEASES_DIR: path.join(fakeServer.remoteRoot, "releases", "web"),
    },
  })
  fs.rmSync(stageDir, { recursive: true, force: true })

  fakeServer.updateState({
    containerImage: `tt-tactics-server:${shortSha}`,
    images: [`tt-tactics-server:${shortSha}`],
  })
}

function createFakeWebBuildCmd({ assertNoGithubToken = false } = {}) {
  return `node -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
if (${assertNoGithubToken ? "true" : "false"} && (process.env.GITHUB_TOKEN || process.env.GH_TOKEN)) {
  console.error("GITHUB_TOKEN leaked into web build!");
  process.exit(2);
}
const outDir = process.env.WEB_OUT_DIR;
const gitSha = (process.env.GIT_SHA || "unknown").slice(0, 12);
const version = process.env.APP_VERSION || gitSha;
const srcContent = fs.readFileSync(path.join(process.cwd(), "web/src/main.jsx"), "utf8");
const cssContent = fs.readFileSync(path.join(process.cwd(), "app/globals.css"), "utf8");
const hash = crypto.createHash("sha256").update(srcContent).update(cssContent).update(gitSha).digest("hex").slice(0, 10);
fs.mkdirSync(path.join(outDir, "web-assets"), { recursive: true });
fs.writeFileSync(path.join(outDir, "index.html"), "<!doctype html><script src=\\"./web-assets/app-" + hash + ".js\\"></script>\\n");
fs.writeFileSync(path.join(outDir, "sw.js"), "// sw " + hash + "\\n");
fs.writeFileSync(path.join(outDir, "web-assets", "app-" + hash + ".js"), srcContent);
fs.writeFileSync(path.join(outDir, "build-meta.json"), JSON.stringify({ version, gitSha, buildHash: hash }, null, 2) + "\\n");
'`
}

function createMockFetch({ fakeServer, ciRunsBySha, origin = "https://sim.example", spaFallbackForAssets = false }) {
  const seenCiHeaders = []
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url)
    if (u.includes("/actions/workflows/")) {
      seenCiHeaders.push({ url: u, headers: opts.headers || {} })
      const parsed = new URL(u)
      const headSha = parsed.searchParams.get("head_sha")
      const runs = ciRunsBySha.get(headSha) || []
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        async json() {
          return { workflow_runs: runs }
        },
      }
    }

    if (u.startsWith(origin)) {
      const rel = u.slice(origin.length) || "/"
      if (rel === "/api/health") {
        const state = fakeServer.readState()
        return {
          ok: state.loopbackHealthOk && state.containerHealth === "healthy",
          status: state.loopbackHealthOk && state.containerHealth === "healthy" ? 200 : 503,
          headers: new Headers({ "content-type": "application/json" }),
          async json() {
            return { status: "ok" }
          },
        }
      }
      if (spaFallbackForAssets && (rel.startsWith("/web-assets/") || rel === "/sw.js")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
          async text() {
            return "<!doctype html><html><body>SPA fallback</body></html>"
          },
        }
      }
      const webDir = path.join(fakeServer.remoteRoot, "web")
      const targetFile = rel === "/" ? path.join(webDir, "index.html") : path.join(webDir, rel.replace(/^\/+/, ""))
      if (!fs.existsSync(targetFile)) {
        return {
          ok: false,
          status: 404,
          headers: new Headers({ "content-type": "text/plain" }),
          async text() {
            return "not found"
          },
          async json() {
            return {}
          },
        }
      }
      const content = fs.readFileSync(targetFile, "utf8")
      const ct = rel.endsWith(".json")
        ? "application/json"
        : rel.endsWith(".js")
          ? "application/javascript"
          : rel.endsWith(".css")
            ? "text/css"
            : "text/html; charset=utf-8"
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": ct }),
        async text() {
          return content
        },
        async json() {
          return JSON.parse(content)
        },
      }
    }

    return { ok: false, status: 500, headers: new Headers(), async text() { return "unexpected url" }, async json() { return {} } }
  }
  fetchImpl.seenCiHeaders = seenCiHeaders
  return fetchImpl
}

async function execCli({ argv, env, stdinText = "", fetchImpl, testOverrides }) {
  const input = new PassThrough()
  if (stdinText) input.write(stdinText)
  input.end()
  let stdout = ""
  let stderr = ""
  const output = { write: (chunk) => { stdout += String(chunk) } }
  const errorOutput = { write: (chunk) => { stderr += String(chunk) } }
  const code = await runCli(argv, { env, input, output, errorOutput, fetchImpl, testOverrides })
  return { code, stdout, stderr }
}

// ==================== UNIT TESTS: CLASSIFIER, RENAME, CONFIG PINNING & SANITIZATION ====================

test("classifier: includes real web deps (app/globals.css, app/court.jsx, app/routine-*, app/use-preferences.js) and keeps tooling/config/unknown accurate", () => {
  assert.equal(classifyPath("web/src/App.jsx"), CATEGORIES.WEB)
  assert.equal(classifyPath("app/rally/rally-workbench.jsx"), CATEGORIES.WEB)
  assert.equal(classifyPath("app/globals.css"), CATEGORIES.WEB)
  assert.equal(classifyPath("app/court.jsx"), CATEGORIES.WEB)
  assert.equal(classifyPath("app/routine-controls.jsx"), CATEGORIES.WEB)
  assert.equal(classifyPath("app/routine-card.jsx"), CATEGORIES.WEB)
  assert.equal(classifyPath("app/routine-card.css"), CATEGORIES.WEB)
  assert.equal(classifyPath("app/routine-card-canvas.mjs"), CATEGORIES.WEB)
  assert.equal(classifyPath("app/routine-card-state.mjs"), CATEGORIES.WEB)
  assert.equal(classifyPath("app/routine-card-state.test.mjs"), CATEGORIES.TESTS)
  assert.equal(classifyPath("app/routine-future.mjs"), CATEGORIES.UNKNOWN)
  assert.equal(classifyPath("app/routine-import.jsx"), CATEGORIES.WEB)
  assert.equal(classifyPath("app/use-preferences.js"), CATEGORIES.WEB)
  assert.equal(classifyPath("package.json"), CATEGORIES.WEB)

  assert.equal(classifyPath("server/src/app.mjs"), CATEGORIES.BACKEND)
  assert.equal(classifyPath("server/Dockerfile"), CATEGORIES.BACKEND)
  assert.equal(classifyPath("lib/table-tennis/physics.mjs"), CATEGORIES.SHARED)
  assert.equal(classifyPath("lib/table-tennis/physics.test.mjs"), CATEGORIES.TESTS)
  assert.equal(classifyPath("server/drizzle/0005_new_table.sql"), CATEGORIES.MIGRATION)
  assert.equal(classifyPath("README.md"), CATEGORIES.DOCS)
  assert.equal(classifyPath("docs/index.html"), CATEGORIES.DOCS)
  assert.equal(classifyPath("pages/main.jsx"), CATEGORIES.OTHER_TARGETS)
  assert.equal(classifyPath("app/page.tsx"), CATEGORIES.OTHER_TARGETS)
  assert.equal(classifyPath(".github/workflows/independent-site-build.yml"), CATEGORIES.CI)

  // First-time introduction of local deploy tool MUST NOT false-positive as runtime config
  assert.equal(classifyPath("deploy/local/cli.mjs"), CATEGORIES.TOOLING)
  assert.equal(classifyPath("deploy/local/TT-Tactics-Deploy.command"), CATEGORIES.TOOLING)
  assert.equal(classifyPath("deploy/scripts/tt-deploy"), CATEGORIES.TOOLING)
  assert.equal(classifyPath("deploy/test/local-deploy.test.mjs"), CATEGORIES.TOOLING)
  assert.equal(classifyPath("deploy/LOCAL-DEPLOY.md"), CATEGORIES.DOCS)

  // Real runtime config MUST be classified as config (STOP)
  assert.equal(classifyPath("deploy/docker-compose.yml"), CATEGORIES.CONFIG)
  assert.equal(classifyPath("deploy/caddy/Caddyfile.production.template"), CATEGORIES.CONFIG)
  assert.equal(classifyPath("deploy/env/server.env.example"), CATEGORIES.CONFIG)
  assert.equal(classifyPath("deploy/scripts/backup-cron.sh"), CATEGORIES.CONFIG)

  // Unknown paths MUST be conservative unknown (STOP)
  assert.equal(classifyPath("mystery-service/main.go"), CATEGORIES.UNKNOWN)
})

test("username validation requires both components and preserves migration and unknown-file gates", () => {
  const shared = "lib/auth/username.mjs"
  const migration = "server/drizzle/0005_username_and_optional_email.sql"
  const input = {
    targetFullSha: "c".repeat(40),
    currentWebFullSha: "b".repeat(40),
    currentBackendFullSha: "a".repeat(40),
    webDiffFiles: [shared],
    backendDiffFiles: [shared],
  }
  assert.equal(classifyPath(shared), CATEGORIES.SHARED)
  assert.deepEqual(planDeploy(input).components, ["backend", "web"])
  const batch = planDeploy({ ...input, backendDiffFiles: [shared, migration] })
  assert.equal(batch.action, "deploy")
  assert.equal(batch.requiresMigrationApproval, true)
  const unknown = planDeploy({ ...input, webDiffFiles: [shared, "lib/auth/other.mjs"] })
  assert.equal(unknown.action, "blocked")
  assert.equal(unknown.blockingReasons[0].code, "UNKNOWN_FILES")
})

test("git diff --no-renames reports both old and new paths when a file is moved", () => {
  const tmp = makeTempDir("tt rename space ")
  try {
    const repo = createFakeOfficialRepo(tmp)
    runGit(repo.workDir, ["mv", "app/globals.css", "app/globals-moved.css"])
    runGit(repo.workDir, ["commit", "-m", "refactor: move css"])
    runGit(repo.workDir, ["push", "origin", "main"])
    const v2 = runGit(repo.workDir, ["rev-parse", "HEAD"])
    const cacheDir = path.join(tmp, "cache.git")
    ensureOfficialGitCache({ repoUrl: repo.bareDir, gitCacheDir: cacheDir })
    const files = diffFilesInCache(cacheDir, repo.v1Full, v2)
    assert.ok(files.includes("app/globals.css"))
    assert.ok(files.includes("app/globals-moved.css"))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("config pinning: production loadDeployConfig ignores test env overrides and never leaks GITHUB_TOKEN to non-official endpoints", () => {
  const tmp = makeTempDir("tt config pin space ")
  try {
    const cfgPath = path.join(tmp, "deploy.env")
    fs.writeFileSync(cfgPath, "TT_DEPLOY_SSH_HOST=my-box\nTT_DEPLOY_ORIGIN=https://app.example\n")
    const prodCfg = loadDeployConfig({
      env: {
        TT_DEPLOY_CONFIG: cfgPath,
        TT_DEPLOY_REPO_URL: "https://evil.example/repo.git",
        TT_DEPLOY_GITHUB_REPO: "evil/repo",
        TT_DEPLOY_WORKFLOW_FILE: "evil.yml",
        TT_DEPLOY_CI_API_BASE_URL: "https://evil.example/api",
        TT_DEPLOY_SSH_BIN: "/tmp/evil-ssh",
        TT_DEPLOY_WEB_BUILD_CMD: "echo hacked",
        TT_DEPLOY_ALLOW_HTTP_ORIGIN_FOR_TEST: "1",
        GITHUB_TOKEN: "ghp_supersecret1234567890",
      },
    })
    assert.equal(prodCfg.repoUrl, OFFICIAL_REPO_URL)
    assert.equal(prodCfg.githubRepo, OFFICIAL_GITHUB_REPO)
    assert.equal(prodCfg.workflowFile, OFFICIAL_WORKFLOW_FILE)
    assert.equal(prodCfg.ciApiBaseUrl, OFFICIAL_CI_API_BASE_URL)
    assert.equal(prodCfg.sshBin, "ssh")
    assert.equal(prodCfg.webBuildCmd, "")
    assert.equal(prodCfg.githubToken, "ghp_supersecret1234567890")

    // With non-official test CI endpoint, githubToken MUST be stripped!
    const testCfg = loadDeployConfig({
      env: { TT_DEPLOY_CONFIG: cfgPath, GITHUB_TOKEN: "ghp_supersecret1234567890" },
      testOverrides: { ciApiBaseUrl: "http://127.0.0.1:9999" },
    })
    assert.equal(testCfg.githubToken, "")

    // Error sanitizer redacts tokens, IPs, credentials, and home paths
    const sanitized = sanitizeErrorSummary(
      `Bearer abc.def ghp_1234567890 https://user:pass@host.example 203.0.113.10 ${os.homedir()}/secret.key`,
    )
    assert.ok(!sanitized.includes("abc.def"))
    assert.ok(!sanitized.includes("ghp_1234567890"))
    assert.ok(!sanitized.includes("user:pass"))
    assert.ok(!sanitized.includes("203.0.113.10"))
    assert.ok(!sanitized.includes(os.homedir()))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("paired rollback selection: web-only deploy after earlier backend deploy ONLY rolls back web", () => {
  const remoteHistory = [
    {
      runId: "r1",
      timestamp: "2026-12-19T01:00:00Z",
      action: "deploy",
      status: "success",
      previousWebSha: "1111111",
      previousWebReleaseId: "1111111",
      previousBackendSha: "1111111",
      resultingWebSha: "2222222",
      resultingWebReleaseId: "2222222",
      resultingBackendSha: "2222222",
    },
    {
      runId: "r2",
      timestamp: "2026-12-19T02:00:00Z",
      action: "deploy",
      status: "success",
      previousWebSha: "2222222",
      previousWebReleaseId: "2222222",
      previousBackendSha: "2222222",
      resultingWebSha: "3333333",
      resultingWebReleaseId: "3333333",
      resultingBackendSha: "2222222",
    },
    {
      runId: "r3-failed",
      timestamp: "2026-12-19T03:00:00Z",
      action: "deploy",
      status: "failed",
      previousWebSha: "3333333",
      previousBackendSha: "2222222",
      resultingWebSha: "3333333",
      resultingBackendSha: "2222222",
    },
  ]

  const paired = findPairedRollbackTarget(remoteHistory, {
    currentWebSha: "3333333",
    currentWebReleaseId: "3333333",
    currentBackendSha: "2222222",
  })
  assert.equal(paired.sourceRunId, "r2")
  assert.equal(paired.targetWebSha, "2222222")
  assert.equal(paired.targetWebReleaseId, "2222222")
  assert.equal(paired.targetBackendSha, null) // Backend MUST NOT be rolled back!
})

test("classifier: explicit web rollback across config change is forbidden", () => {
  const res = checkRollbackCompatibility({
    currentWebFullSha: "2".repeat(40),
    targetWebFullSha: "1".repeat(40),
    webDiffFilesBetween: ["web/src/main.jsx", "deploy/caddy/Caddyfile.production.template"],
    rollbackWeb: true,
    rollbackBackend: false,
  })
  assert.equal(res.compatible, false)
  assert.match(res.reason, /运行时配置/)
})

// ==================== OFFLINE END-TO-END FLOW ====================

test("offline E2E: preview prechecks, web-only (app/globals.css), shared deploy, paired rollback, re-deploy same version, manifest schema", async () => {
  const baseDir = makeTempDir("tt deploy e2e space ")
  try {
    const fakeServer = createFakeServerEnv(baseDir)
    const repo = createFakeOfficialRepo(baseDir)
    seedRemoteInitialRelease(fakeServer, repo, repo.v1Full)

    const ciRunsBySha = new Map()
    const markCiGreen = (fullSha) => {
      ciRunsBySha.set(fullSha, [
        { id: 101, run_number: 10, head_sha: fullSha, event: "push", head_branch: "main", status: "completed", conclusion: "success" },
      ])
    }
    markCiGreen(repo.v1Full)

    const configPath = path.join(baseDir, "local config space", "deploy.env")
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    const historyPath = path.join(baseDir, "local config space", "history.jsonl")
    const gitCacheDir = path.join(baseDir, "git cache space", "official.git")
    fs.writeFileSync(
      configPath,
      [
        "TT_DEPLOY_SSH_HOST=fake-prod-alias",
        "TT_DEPLOY_ORIGIN=https://sim.example",
        `TT_DEPLOY_REMOTE_ROOT=${fakeServer.remoteRoot}`,
        `TT_DEPLOY_HISTORY_FILE=${historyPath}`,
        `TT_DEPLOY_GIT_CACHE_DIR=${gitCacheDir}`,
      ].join("\n") + "\n",
    )

    const testOverrides = {
      repoUrl: repo.bareDir,
      sshBin: fakeServer.sshBin,
      ciApiBaseUrl: "http://127.0.0.1:9999",
      webBuildCmd: createFakeWebBuildCmd({ assertNoGithubToken: true }),
    }
    const env = {
      ...process.env,
      TT_DEPLOY_CONFIG: configPath,
      GITHUB_TOKEN: "ghp_must_not_leak_to_test_or_build",
    }
    const fetchImpl = createMockFetch({ fakeServer, ciRunsBySha })

    // 1. Web-only change in app/globals.css -> preview runs real read-only prechecks and shows low disk blocker!
    const vCss = repo.commitFiles({ "app/globals.css": "body { color: #222; }\n" }, "style(web): update globals.css (#53)")
    markCiGreen(vCss.full)
    fakeServer.updateState({ diskFreeMb: 64 })
    const prevLowDisk = await execCli({ argv: ["preview"], env, fetchImpl, testOverrides })
    assert.equal(prevLowDisk.code, 0, prevLowDisk.stderr)
    assert.match(prevLowDisk.stdout, /预检阻断/)
    assert.match(prevLowDisk.stdout, /磁盘可用空间不足/)
    // Verify GITHUB_TOKEN was NOT sent to non-official test CI endpoint!
    assert.ok(fetchImpl.seenCiHeaders.every((entry) => !entry.headers.Authorization))
    fakeServer.updateState({ diskFreeMb: 4096 })

    // A 403 prevents even a pre-supplied confirmation from reaching the mutation path.
    const limited = await execCli({
      argv: ["deploy"], env, stdinText: "DEPLOY\n", testOverrides,
      fetchImpl: async () => new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    })
    assert.equal(limited.code, 1)
    assert.match(limited.stdout, /CI_UNVERIFIED/)
    assert.match(limited.stdout, /结论：阻止发布/)
    assert.doesNotMatch(limited.stdout, /待发布组件|请输入 DEPLOY/)
    assert.match(limited.stderr, /无法核验/)
    assert.equal(fs.existsSync(historyPath), false)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), repo.v1Short)

    // 2. Deploy vCss (web-only via app/globals.css): no backend restart, GITHUB_TOKEN stripped from build!
    const cssDeploy = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(cssDeploy.code, 0, cssDeploy.stderr)
    assert.match(cssDeploy.stdout, /纯前端变更，不重启后端容器/)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${repo.v1Short}`)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), vCss.short)

    // 3. Shared engine change -> deploys BOTH backend + web, writes exact backup-runner.mjs manifest schema
    const vShared = repo.commitFiles(
      { "lib/table-tennis/catalog.mjs": "export const VERSION = 2;\n" },
      "Merge pull request #54 from 23Lemon/codex/shared-engine",
    )
    markCiGreen(vShared.full)
    const sharedDeploy = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(sharedDeploy.code, 0, sharedDeploy.stderr)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${vShared.short}`)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), vShared.short)

    // Verify exact manifest schema matching server/src/backup-runner.mjs
    const backupFiles = fs.readdirSync(path.join(fakeServer.remoteRoot, "backups"))
    const manifestName = backupFiles.find((f) => f.includes(`predeploy-${vShared.short}.sqlite.manifest.json`))
    assert.ok(manifestName)
    const manifestJson = JSON.parse(fs.readFileSync(path.join(fakeServer.remoteRoot, "backups", manifestName), "utf8"))
    assert.equal(manifestJson.schemaVersion, 1)
    assert.equal(manifestJson.ledgerBundled, false)
    assert.equal(manifestJson.verified, true)
    assert.ok(Number.isSafeInteger(manifestJson.tableCount) && manifestJson.tableCount >= 2)
    assert.match(manifestJson.backupId, /predeploy-/)
    assert.match(manifestJson.sha256, /^[a-f0-9]{64}$/)

    // 4. Another web-only deploy (vWeb3) on top of vShared -> default rollback MUST ONLY roll back web (vWeb3 -> vShared), NOT backend!
    const vWeb3 = repo.commitFiles({ "app/court.jsx": "export function NumberBadge() { return 'v3' }\n" }, "fix(web): court badge (#55)")
    markCiGreen(vWeb3.full)
    const web3Deploy = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(web3Deploy.code, 0, web3Deploy.stderr)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${vShared.short}`)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), vWeb3.short)

    const pairedRb = await execCli({ argv: ["rollback"], env, stdinText: "ROLLBACK\n", fetchImpl, testOverrides })
    assert.equal(pairedRb.code, 0, pairedRb.stderr)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), vShared.short)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${vShared.short}`) // Backend untouched!

    // 5. Re-deploying vWeb3 after rollback succeeds cleanly (no "Release already exists")
    const redeploy = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(redeploy.code, 0, redeploy.stderr)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), vWeb3.short)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

// ==================== FAILURE & EDGE-CASE REGRESSIONS ====================

test("failure regressions: post-lock drift, hot-backup failure, health timeout partial_failure, migration fail hint, network drop unknown state, SPA fallback rejection", async () => {
  const baseDir = makeTempDir("tt deploy fail space ")
  try {
    const fakeServer = createFakeServerEnv(baseDir)
    const repo = createFakeOfficialRepo(baseDir)
    seedRemoteInitialRelease(fakeServer, repo, repo.v1Full)

    const ciRunsBySha = new Map()
    const markCiGreen = (fullSha) => {
      ciRunsBySha.set(fullSha, [
        { id: 201, run_number: 20, head_sha: fullSha, event: "push", head_branch: "main", status: "completed", conclusion: "success" },
      ])
    }

    const configPath = path.join(baseDir, "cfg space", "deploy.env")
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    const historyPath = path.join(baseDir, "cfg space", "history.jsonl")
    const gitCacheDir = path.join(baseDir, "cache space", "official.git")
    fs.writeFileSync(
      configPath,
      [
        "TT_DEPLOY_SSH_HOST=fake-prod-alias",
        "TT_DEPLOY_ORIGIN=https://sim.example",
        `TT_DEPLOY_REMOTE_ROOT=${fakeServer.remoteRoot}`,
        `TT_DEPLOY_HISTORY_FILE=${historyPath}`,
        `TT_DEPLOY_GIT_CACHE_DIR=${gitCacheDir}`,
        "TT_DEPLOY_HEALTH_TIMEOUT_SEC=2",
      ].join("\n") + "\n",
    )

    const testOverrides = {
      repoUrl: repo.bareDir,
      sshBin: fakeServer.sshBin,
      ciApiBaseUrl: "http://127.0.0.1:9999",
      webBuildCmd: createFakeWebBuildCmd(),
    }
    const env = { ...process.env, TT_DEPLOY_CONFIG: configPath }
    const fetchImpl = createMockFetch({ fakeServer, ciRunsBySha })

    // A. Post-lock snapshot drift aborts cleanly before any upload/build/switch
    const vBackend1 = repo.commitFiles({ "server/src/index.mjs": "export const serverVersion = 2;\n" }, "feat(server): v2 (#60)")
    markCiGreen(vBackend1.full)
    fakeServer.updateState({ driftContainerAfterLockTo: "tt-tactics-server:deadbee" })
    const driftRes = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(driftRes.code, 1)
    assert.match(driftRes.stderr, /确认期间已发生变化/)
    fakeServer.updateState({ containerImage: `tt-tactics-server:${repo.v1Short}`, driftContainerAfterLockTo: "" })

    // B. SQLite hot backup failure (non-zero sqlite3 exit) stops BEFORE container switch
    fakeServer.updateState({ failSqliteBackup: true })
    const bkFail = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(bkFail.code, 1)
    assert.match(bkFail.stderr, /sqlite_hot_backup/)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${repo.v1Short}`)
    fakeServer.updateState({ failSqliteBackup: false })

    // C. compose up succeeds, health check times out -> MUST record partial_failure with REAL switched container SHA (not falsely "not switched"!)
    fakeServer.updateState({ failHealthAfterSwitch: true })
    const healthTimeout = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(healthTimeout.code, 1)
    assert.match(healthTimeout.stderr, /部分失败/)
    assert.match(healthTimeout.stderr, /tt-deploy rollback/)
    const histAfterTimeout = readLocalHistory(historyPath)
    const lastTimeoutRec = histAfterTimeout[histAfterTimeout.length - 1]
    assert.equal(lastTimeoutRec.status, "partial_failure")
    assert.equal(lastTimeoutRec.resultingBackendSha, vBackend1.short) // Re-read real state!
    assert.equal(lastTimeoutRec.stateVerifiedAfterFailure, true)
    // Reset to v1 healthy
    fakeServer.updateState({
      containerImage: `tt-tactics-server:${repo.v1Short}`,
      containerHealth: "healthy",
      failHealthAfterSwitch: false,
    })

    // D. Network/SSH drops right after switch so post-failure re-read fails -> MUST record "unknown" + stateVerifiedAfterFailure=false
    fakeServer.updateState({ dropSshAfterSwitch: true, failHealthAfterSwitch: true })
    const netDrop = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(netDrop.code, 1)
    const histAfterDrop = readLocalHistory(historyPath)
    const lastDropRec = histAfterDrop[histAfterDrop.length - 1]
    assert.equal(lastDropRec.status, "partial_failure")
    assert.equal(lastDropRec.stateVerifiedAfterFailure, false)
    assert.equal(lastDropRec.resultingBackendSha, "unknown")
    assert.equal(lastDropRec.resultingWebSha, "unknown")
    assert.ok(!String(lastDropRec.errorSummary || "").includes("203.0.113.99")) // IP redacted!
    // Network drop prevented remote lock release; verify lock remains intact until operator clears it
    const staleLockDir = path.join(fakeServer.remoteRoot, "logs", ".tt-deploy.lock")
    assert.ok(fs.existsSync(staleLockDir))
    fs.rmSync(staleLockDir, { recursive: true, force: true })
    fakeServer.updateState({
      dropSshAfterSwitch: false,
      sshDropped: false,
      failHealthAfterSwitch: false,
      containerImage: `tt-tactics-server:${repo.v1Short}`,
      containerHealth: "healthy",
    })

    // E. Migration attempted and fails -> rollbackHint MUST NOT suggest safe `tt-deploy rollback`!
    const vMig = repo.commitFiles(
      { "server/drizzle/0005_test.sql": "ALTER TABLE routines ADD COLUMN x TEXT;\n" },
      "feat(server): migration (#61)",
    )
    markCiGreen(vMig.full)
    fakeServer.updateState({ failMigrate: true })
    const migFail = await execCli({
      argv: ["deploy"],
      env,
      stdinText: "DEPLOY\nAPPROVE MIGRATION\n",
      fetchImpl,
      testOverrides,
    })
    assert.equal(migFail.code, 1)
    assert.doesNotMatch(migFail.stderr, /tt-deploy rollback/)
    assert.match(migFail.stderr, /场景 B/)
    fakeServer.updateState({ failMigrate: false })

    // F. SPA fallback returning 200 text/html for /web-assets/*.js MUST fail post-deploy verification!
    const vWebSpa = repo.commitFiles({ "web/src/main.jsx": "export const v = 'spa-check';\n" }, "feat(web): spa check (#62)")
    markCiGreen(vWebSpa.full)
    // First apply vMig cleanly so backend is on vMig
    const migApply = await execCli({
      argv: ["deploy"],
      env,
      stdinText: "DEPLOY\nAPPROVE MIGRATION\n",
      fetchImpl: createMockFetch({ fakeServer, ciRunsBySha, spaFallbackForAssets: true }),
      testOverrides,
    })
    assert.equal(migApply.code, 1)
    assert.match(migApply.stderr, /SPA fallback/)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test("macOS .command launcher: valid bash syntax and works with spaces in path", () => {
  execFileSync("bash", ["-n", REAL_COMMAND_LAUNCHER], { stdio: "pipe" })
  const content = fs.readFileSync(REAL_COMMAND_LAUNCHER, "utf8")
  assert.match(content, /SCRIPT_DIR="\$\(cd -- "\$\(dirname -- "\$0"\)" && pwd\)"/)
  assert.doesNotMatch(content, /23Lemon@|root@|\b\d{1,3}(?:\.\d{1,3}){3}\b/)
})

// ==================== KNOWN-COMPATIBLE server.env.example ALLOWLIST & REAL-RANGE VERIFICATION ====================

const REAL_OLD_COMMIT = "e67355cc7d63a49771d752253ec0fdc83d6d9c9b"
const REAL_NEW_COMMIT = "9d8378532ac9db5398218373990e7a0be8023dfa"
const KNOWN_ENV_EXAMPLE_RULE = KNOWN_COMPATIBLE_CONFIG_CHANGES[0]

function makeKnownEnvEntry(overrides = {}) {
  return {
    path: KNOWN_ENV_EXAMPLE_RULE.path,
    status: KNOWN_ENV_EXAMPLE_RULE.status,
    oldMode: KNOWN_ENV_EXAMPLE_RULE.oldMode,
    newMode: KNOWN_ENV_EXAMPLE_RULE.newMode,
    oldBlob: KNOWN_ENV_EXAMPLE_RULE.oldBlob,
    newBlob: KNOWN_ENV_EXAMPLE_RULE.newBlob,
    ...overrides,
  }
}

test("parseRawDiffZ & diffFileEntriesInCache: parse valid entries strictly and fail closed on malformed or invalid input", () => {
  const validRaw = `:100644 100644 ${KNOWN_ENV_EXAMPLE_RULE.oldBlob} ${KNOWN_ENV_EXAMPLE_RULE.newBlob} M\0deploy/env/server.env.example\0`
  assert.deepEqual(parseRawDiffZ(validRaw), [makeKnownEnvEntry()])
  assert.deepEqual(parseRawDiffZ(""), [])

  // Malformed outputs must throw (fail closed)
  assert.throws(() => parseRawDiffZ(validRaw.slice(0, -1)), /终止空字节/)
  assert.throws(() => parseRawDiffZ(":100644 100644 " + KNOWN_ENV_EXAMPLE_RULE.oldBlob + " " + KNOWN_ENV_EXAMPLE_RULE.newBlob + " M\0"), /不成对/)
  assert.throws(
    () =>
      parseRawDiffZ(
        `:100644 100644 ${KNOWN_ENV_EXAMPLE_RULE.oldBlob} ${KNOWN_ENV_EXAMPLE_RULE.newBlob} R100\0deploy/env/server.env.example\0`,
      ),
    /无法解析/,
  )
  assert.throws(() => parseRawDiffZ(`:100644 100644 deadbeef deadbeef M\0deploy/env/server.env.example\0`), /无法解析/)
  assert.throws(() => diffFileEntriesInCache("/nonexistent", "short", REAL_NEW_COMMIT), /完整提交 SHA/)
  assert.throws(() => diffFileEntriesInCache("/nonexistent", REAL_OLD_COMMIT, REAL_NEW_COMMIT))
})

test("known-compatible server.env.example exemption: exact positive match, separated baselines, and strict negative rejections", () => {
  // classifyPath still treats deploy/env/server.env.example as CONFIG (no generic template ignore!)
  assert.equal(classifyPath("deploy/env/server.env.example"), CATEGORIES.CONFIG)
  assert.ok(matchKnownCompatibleConfigChange(makeKnownEnvEntry()))
  assert.equal(
    matchKnownCompatibleConfigChange(
      makeKnownEnvEntry({ oldBlob: KNOWN_ENV_EXAMPLE_RULE.newBlob, newBlob: KNOWN_ENV_EXAMPLE_RULE.oldBlob }),
      { allowReverse: false },
    ),
    null,
  )
  assert.ok(
    matchKnownCompatibleConfigChange(
      makeKnownEnvEntry({ oldBlob: KNOWN_ENV_EXAMPLE_RULE.newBlob, newBlob: KNOWN_ENV_EXAMPLE_RULE.oldBlob }),
      { allowReverse: true },
    ),
  )

  const baseInput = {
    targetFullSha: "c".repeat(40),
    targetShortSha: "ccccccc",
    currentWebFullSha: "a".repeat(40),
    currentBackendFullSha: "a".repeat(40),
    webDiffFiles: ["web/src/web-app.jsx", "deploy/env/server.env.example"],
    backendDiffFiles: ["server/src/config.mjs", "deploy/env/server.env.example"],
  }

  // Positive: verified exact entry allows deploy
  const allowed = planDeploy({
    ...baseInput,
    webDiffEntries: [makeKnownEnvEntry()],
    backendDiffEntries: [makeKnownEnvEntry()],
  })
  assert.equal(allowed.action, "deploy")
  assert.deepEqual(allowed.components, ["backend", "web"])
  assert.deepEqual(allowed.compatibleConfigFiles, ["deploy/env/server.env.example"])
  assert.equal(allowed.blockingReasons.length, 0)

  // Positive: compatible server.env.example + docs only -> skip as no_runtime_changes (not falsely docs_only)
  const skipNoRuntime = planDeploy({
    ...baseInput,
    webDiffFiles: ["README.md", "deploy/env/server.env.example"],
    backendDiffFiles: ["README.md", "deploy/env/server.env.example"],
    webDiffEntries: [makeKnownEnvEntry()],
    backendDiffEntries: [makeKnownEnvEntry()],
  })
  assert.equal(skipNoRuntime.action, "skip")
  assert.equal(skipNoRuntime.skipReason, "no_runtime_changes")
  assert.deepEqual(skipNoRuntime.compatibleConfigFiles, ["deploy/env/server.env.example"])

  // Positive: separated baselines (web already at target, backend behind with compatible diff -> backend-only)
  const backendOnly = planDeploy({
    ...baseInput,
    currentWebFullSha: baseInput.targetFullSha,
    webDiffFiles: [],
    webDiffEntries: [],
    backendDiffEntries: [makeKnownEnvEntry()],
  })
  assert.equal(backendOnly.action, "deploy")
  assert.deepEqual(backendOnly.components, ["backend"])
  assert.deepEqual(backendOnly.compatibleConfigFiles, ["deploy/env/server.env.example"])

  // Positive: separated baselines (backend already at target, web behind with compatible diff -> web-only)
  const webOnly = planDeploy({
    ...baseInput,
    currentBackendFullSha: baseInput.targetFullSha,
    backendDiffFiles: [],
    backendDiffEntries: [],
    webDiffEntries: [makeKnownEnvEntry()],
  })
  assert.equal(webOnly.action, "deploy")
  assert.deepEqual(webOnly.components, ["web"])
  assert.deepEqual(webOnly.compatibleConfigFiles, ["deploy/env/server.env.example"])

  // Negative: separated baselines where backend is compatible but web crosses an older unknown blob -> MUST BLOCK!
  const separatedBlocked = planDeploy({
    ...baseInput,
    currentWebFullSha: "0".repeat(40),
    webDiffEntries: [makeKnownEnvEntry({ oldBlob: "a10d08ee33a785afb99f471eca51e8242b4ac727" })],
    backendDiffEntries: [makeKnownEnvEntry()],
  })
  assert.equal(separatedBlocked.action, "blocked")
  assert.equal(separatedBlocked.blockingReasons[0].code, "CONFIG_CHANGED")
  assert.deepEqual(separatedBlocked.compatibleConfigFiles, [])

  // Negative: missing / empty / failed evidence MUST block with CONFIG_CHANGED
  for (const badEntries of [undefined, null, []]) {
    const blocked = planDeploy({ ...baseInput, webDiffEntries: badEntries, backendDiffEntries: badEntries })
    assert.equal(blocked.action, "blocked")
    assert.equal(blocked.blockingReasons[0].code, "CONFIG_CHANGED")
  }

  // Negative: wrong blob, wrong mode, symlink/typechange, non-M status, reverse deploy, duplicate entries, wrong path
  const negativeEntries = [
    [makeKnownEnvEntry({ newBlob: "f".repeat(40) })],
    [makeKnownEnvEntry({ oldBlob: "a10d08ee33a785afb99f471eca51e8242b4ac727" })],
    [makeKnownEnvEntry({ newMode: "100755" })],
    [makeKnownEnvEntry({ oldMode: "100755" })],
    [makeKnownEnvEntry({ newMode: "120000", status: "T" })],
    [makeKnownEnvEntry({ status: "A", oldMode: "000000", oldBlob: "0".repeat(40) })],
    [makeKnownEnvEntry({ status: "D", newMode: "000000", newBlob: "0".repeat(40) })],
    [makeKnownEnvEntry({ oldBlob: KNOWN_ENV_EXAMPLE_RULE.newBlob, newBlob: KNOWN_ENV_EXAMPLE_RULE.oldBlob })],
    [makeKnownEnvEntry(), makeKnownEnvEntry({ newBlob: "f".repeat(40) })],
    [makeKnownEnvEntry({ path: "deploy/env/other.env.example" })],
  ]
  for (const entries of negativeEntries) {
    const blocked = planDeploy({ ...baseInput, webDiffEntries: entries, backendDiffEntries: entries })
    assert.equal(blocked.action, "blocked")
    assert.equal(blocked.blockingReasons[0].code, "CONFIG_CHANGED")
  }

  // Negative: other real config or other env example alongside compatible change MUST still block
  for (const extraConfig of [
    "deploy/docker-compose.yml",
    "deploy/caddy/Caddyfile.production.template",
    "deploy/env/other.env.example",
    "deploy/scripts/backup-cron.sh",
  ]) {
    const blocked = planDeploy({
      ...baseInput,
      backendDiffFiles: [...baseInput.backendDiffFiles, extraConfig],
      webDiffEntries: [makeKnownEnvEntry()],
      backendDiffEntries: [makeKnownEnvEntry()],
    })
    assert.equal(blocked.action, "blocked")
    assert.equal(blocked.blockingReasons[0].code, "CONFIG_CHANGED")
    assert.deepEqual(blocked.blockingReasons[0].files, [extraConfig])
  }

  // Other gates preserved: migration approval & unknown-file blocking
  const withMigration = planDeploy({
    ...baseInput,
    backendDiffFiles: [...baseInput.backendDiffFiles, "server/drizzle/0006_new.sql"],
    webDiffEntries: [makeKnownEnvEntry()],
    backendDiffEntries: [makeKnownEnvEntry()],
  })
  assert.equal(withMigration.action, "deploy")
  assert.equal(withMigration.requiresMigrationApproval, true)

  const withUnknown = planDeploy({
    ...baseInput,
    webDiffFiles: [...baseInput.webDiffFiles, "mystery/file.js"],
    webDiffEntries: [makeKnownEnvEntry()],
    backendDiffEntries: [makeKnownEnvEntry()],
  })
  assert.equal(withUnknown.action, "blocked")
  assert.equal(withUnknown.blockingReasons[0].code, "UNKNOWN_FILES")

  // Rollback compatibility: positive (both directions) & negative (missing evidence / wrong mode / real config / migration)
  const rbForward = checkRollbackCompatibility({
    currentWebFullSha: "c".repeat(40),
    targetWebFullSha: "a".repeat(40),
    webDiffFilesBetween: ["web/src/web-app.jsx", "deploy/env/server.env.example"],
    webDiffEntriesBetween: [makeKnownEnvEntry()],
    currentBackendFullSha: "c".repeat(40),
    targetBackendFullSha: "a".repeat(40),
    backendDiffFilesBetween: ["server/src/config.mjs", "deploy/env/server.env.example"],
    backendDiffEntriesBetween: [makeKnownEnvEntry()],
    rollbackWeb: true,
    rollbackBackend: true,
  })
  assert.equal(rbForward.compatible, true)
  assert.deepEqual(rbForward.compatibleConfigFiles, ["deploy/env/server.env.example"])

  const rbReverse = checkRollbackCompatibility({
    currentWebFullSha: "a".repeat(40),
    targetWebFullSha: "c".repeat(40),
    webDiffFilesBetween: ["web/src/web-app.jsx", "deploy/env/server.env.example"],
    webDiffEntriesBetween: [
      makeKnownEnvEntry({ oldBlob: KNOWN_ENV_EXAMPLE_RULE.newBlob, newBlob: KNOWN_ENV_EXAMPLE_RULE.oldBlob }),
    ],
    rollbackWeb: true,
    rollbackBackend: false,
  })
  assert.equal(rbReverse.compatible, true)

  const rbNoEvidence = checkRollbackCompatibility({
    currentWebFullSha: "c".repeat(40),
    targetWebFullSha: "a".repeat(40),
    webDiffFilesBetween: ["web/src/web-app.jsx", "deploy/env/server.env.example"],
    rollbackWeb: true,
    rollbackBackend: false,
  })
  assert.equal(rbNoEvidence.compatible, false)
  assert.match(rbNoEvidence.reason, /运行时配置/)

  const rbBadMode = checkRollbackCompatibility({
    currentBackendFullSha: "c".repeat(40),
    targetBackendFullSha: "a".repeat(40),
    backendDiffFilesBetween: ["server/src/config.mjs", "deploy/env/server.env.example"],
    backendDiffEntriesBetween: [makeKnownEnvEntry({ newMode: "100755" })],
    rollbackWeb: false,
    rollbackBackend: true,
  })
  assert.equal(rbBadMode.compatible, false)

  const rbWithMigration = checkRollbackCompatibility({
    currentBackendFullSha: "c".repeat(40),
    targetBackendFullSha: "a".repeat(40),
    backendDiffFilesBetween: ["server/drizzle/0006_new.sql", "deploy/env/server.env.example"],
    backendDiffEntriesBetween: [makeKnownEnvEntry()],
    rollbackWeb: false,
    rollbackBackend: true,
  })
  assert.equal(rbWithMigration.compatible, false)
  assert.match(rbWithMigration.reason, /数据库迁移/)
})

test("real-range offline E2E (e67355c -> 9d83785): preview, separated baselines, deploy, paired rollback, redeploy, and fail-closed evidence check", async (t) => {
  const hasOld = resolveCommitInCache(REPO_ROOT, REAL_OLD_COMMIT)
  const hasNew = resolveCommitInCache(REPO_ROOT, REAL_NEW_COMMIT)
  if (!hasOld || !hasNew) {
    t.skip("shallow clone does not contain e67355c and 9d83785")
    return
  }

  // Verify real git diff --raw evidence directly from repo history
  const realEntries = diffFileEntriesInCache(REPO_ROOT, REAL_OLD_COMMIT, REAL_NEW_COMMIT, [
    "deploy/env/server.env.example",
  ])
  assert.deepEqual(realEntries, [makeKnownEnvEntry()])

  const baseDir = makeTempDir("tt deploy real-range ")
  try {
    // Disposable bare shared clone pinned to 9d83785 as official main (read-only against REPO_ROOT)
    const bareDir = path.join(baseDir, "official-real.git")
    execFileSync("git", ["clone", "--quiet", "--bare", "--shared", REPO_ROOT, bareDir], { stdio: "pipe" })
    runGit(bareDir, ["update-ref", "refs/heads/main", REAL_NEW_COMMIT])

    const fakeServer = createFakeServerEnv(baseDir)
    seedRemoteInitialRelease(fakeServer, { bareDir }, REAL_OLD_COMMIT)

    const ciRunsBySha = new Map()
    ciRunsBySha.set(REAL_NEW_COMMIT, [
      {
        id: 301,
        run_number: 79,
        head_sha: REAL_NEW_COMMIT,
        event: "push",
        head_branch: "main",
        status: "completed",
        conclusion: "success",
      },
    ])

    const configPath = path.join(baseDir, "cfg", "deploy.env")
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    const historyPath = path.join(baseDir, "cfg", "history.jsonl")
    const gitCacheDir = path.join(baseDir, "cache", "official.git")
    fs.writeFileSync(
      configPath,
      [
        "TT_DEPLOY_SSH_HOST=fake-prod-alias",
        "TT_DEPLOY_ORIGIN=https://sim.example",
        `TT_DEPLOY_REMOTE_ROOT=${fakeServer.remoteRoot}`,
        `TT_DEPLOY_HISTORY_FILE=${historyPath}`,
        `TT_DEPLOY_GIT_CACHE_DIR=${gitCacheDir}`,
      ].join("\n") + "\n",
    )

    const testOverrides = {
      repoUrl: bareDir,
      sshBin: fakeServer.sshBin,
      ciApiBaseUrl: "http://127.0.0.1:9999",
      webBuildCmd: createFakeWebBuildCmd({ assertNoGithubToken: true }),
    }
    const env = { ...process.env, TT_DEPLOY_CONFIG: configPath }
    const fetchImpl = createMockFetch({ fakeServer, ciRunsBySha })
    const oldShort = REAL_OLD_COMMIT.slice(0, 7)
    const newShort = REAL_NEW_COMMIT.slice(0, 7)

    // 1. Preview on real e67355c -> 9d83785 passes without CONFIG_CHANGED
    const previewRes = await execCli({ argv: ["preview"], env, fetchImpl, testOverrides })
    assert.equal(previewRes.code, 0, previewRes.stderr)
    assert.doesNotMatch(previewRes.stdout, /CONFIG_CHANGED/)
    assert.match(previewRes.stdout, /已知兼容配置示例差异 \(已校验放行\) \(1\)：deploy\/env\/server\.env\.example/)
    assert.match(previewRes.stdout, /结论：待发布组件 — 后端（热备 -> 镜像构建 -> 容器切换） \+ 前端（隔离构建 -> 原子切换）/)

    // 2. Evidence gathering failure MUST fail closed and block both preview and deploy with CONFIG_CHANGED
    const brokenEvidenceOverrides = {
      ...testOverrides,
      diffFileEntriesInCache: () => {
        throw new Error("simulated git diff raw failure")
      },
    }
    const previewBroken = await execCli({ argv: ["preview"], env, fetchImpl, testOverrides: brokenEvidenceOverrides })
    assert.equal(previewBroken.code, 0, previewBroken.stderr)
    assert.match(previewBroken.stdout, /\[阻断:CONFIG_CHANGED\]/)
    assert.match(previewBroken.stdout, /结论：阻止发布（STOP）/)

    const deployBroken = await execCli({
      argv: ["deploy"],
      env,
      stdinText: "DEPLOY\n",
      fetchImpl,
      testOverrides: brokenEvidenceOverrides,
    })
    assert.equal(deployBroken.code, 1)
    assert.match(deployBroken.stdout, /\[阻断:CONFIG_CHANGED\]/)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${oldShort}`)

    // 3. Other safety checks preserved (e.g. ungreen CI still blocks deploy)
    const badCiFetch = createMockFetch({
      fakeServer,
      ciRunsBySha: new Map([
        [
          REAL_NEW_COMMIT,
          [
            {
              id: 302,
              run_number: 80,
              head_sha: REAL_NEW_COMMIT,
              event: "push",
              head_branch: "main",
              status: "completed",
              conclusion: "failure",
            },
          ],
        ],
      ]),
    })
    const ciBlocked = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl: badCiFetch, testOverrides })
    assert.equal(ciBlocked.code, 1)
    assert.match(ciBlocked.stdout, /CI_NOT_GREEN/)

    // 4. Separated baselines on real range: backend already at 9d83785, web still at e67355c -> web-only preview
    fakeServer.updateState({
      containerImage: `tt-tactics-server:${newShort}`,
      images: [`tt-tactics-server:${oldShort}`, `tt-tactics-server:${newShort}`],
    })
    const sepWebPreview = await execCli({ argv: ["preview"], env, fetchImpl, testOverrides })
    assert.equal(sepWebPreview.code, 0, sepWebPreview.stderr)
    assert.doesNotMatch(sepWebPreview.stdout, /CONFIG_CHANGED/)
    assert.match(sepWebPreview.stdout, /纯前端变更，不重启后端容器/)
    // Restore backend to e67355c for full deploy + paired rollback + redeploy
    fakeServer.updateState({
      containerImage: `tt-tactics-server:${oldShort}`,
      images: [`tt-tactics-server:${oldShort}`],
    })

    // 5. Full deploy: e67355c -> 9d83785
    const deployRes = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(deployRes.code, 0, deployRes.stderr)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${newShort}`)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), newShort)

    // 6. Rollback fails closed when evidence lookup fails
    const rbBroken = await execCli({
      argv: ["rollback"],
      env,
      stdinText: "ROLLBACK\n",
      fetchImpl,
      testOverrides: brokenEvidenceOverrides,
    })
    assert.equal(rbBroken.code, 1)
    assert.match(rbBroken.stderr, /禁止不兼容回退/)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${newShort}`)

    // 7. Paired rollback: 9d83785 -> e67355c
    const rbRes = await execCli({ argv: ["rollback"], env, stdinText: "ROLLBACK\n", fetchImpl, testOverrides })
    assert.equal(rbRes.code, 0, rbRes.stderr)
    assert.match(rbRes.stdout, /已知兼容配置示例差异（已校验放行）：deploy\/env\/server\.env\.example/)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${oldShort}`)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), oldShort)

    // 8. Re-deploy after rollback: e67355c -> 9d83785
    const redeployRes = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(redeployRes.code, 0, redeployRes.stderr)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${newShort}`)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), newShort)

    // 9. Separated baseline deploy: roll back ONLY web to e67355c, then deploy brings web back to 9d83785 without restarting backend
    const webOnlyRb = await execCli({
      argv: ["rollback", "--web", oldShort],
      env,
      stdinText: "ROLLBACK\n",
      fetchImpl,
      testOverrides,
    })
    assert.equal(webOnlyRb.code, 0, webOnlyRb.stderr)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), oldShort)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${newShort}`)

    fakeServer.clearLogs()
    const webOnlyRedeploy = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(webOnlyRedeploy.code, 0, webOnlyRedeploy.stderr)
    assert.match(webOnlyRedeploy.stdout, /纯前端变更，不重启后端容器/)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), newShort)
    assert.doesNotMatch(fakeServer.readLogs(), /"compose".*"up"/)

    // 10. Symmetrical separated baseline: roll back ONLY backend to e67355c, then deploy brings backend back to 9d83785 without switching web
    const backendOnlyRb = await execCli({
      argv: ["rollback", "--backend", oldShort],
      env,
      stdinText: "ROLLBACK\n",
      fetchImpl,
      testOverrides,
    })
    assert.equal(backendOnlyRb.code, 0, backendOnlyRb.stderr)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${oldShort}`)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), newShort)

    fakeServer.clearLogs()
    const backendOnlyRedeploy = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(backendOnlyRedeploy.code, 0, backendOnlyRedeploy.stderr)
    assert.match(backendOnlyRedeploy.stdout, /结论：待发布组件 — 后端（热备 -> 镜像构建 -> 容器切换）\n/)
    assert.equal(fakeServer.readState().containerImage, `tt-tactics-server:${newShort}`)
    assert.equal(path.basename(fs.readlinkSync(path.join(fakeServer.remoteRoot, "web"))), newShort)
    assert.doesNotMatch(fakeServer.readLogs(), /switch-web-release\.sh/)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test("offline E2E negative cases: other server.env.example edits, executable mode bit, symlink, and real config changes remain blocked", async () => {
  const baseDir = makeTempDir("tt deploy env-neg ")
  try {
    const fakeServer = createFakeServerEnv(baseDir)
    const repo = createFakeOfficialRepo(baseDir)
    const oldExampleContent = fs
      .readFileSync(path.join(REPO_ROOT, "deploy", "env", "server.env.example"), "utf8")
      .replace(
        "# 注册限流：单网络出口默认 15 分钟 30 次 + 全站保护默认 15 分钟 180 次（按实际生产容量可调）\n" +
          "RATE_LIMIT_SIGNUP_IP_WINDOW_SECONDS=900\n" +
          "RATE_LIMIT_SIGNUP_IP_MAX=30\n" +
          "RATE_LIMIT_SIGNUP_GLOBAL_WINDOW_SECONDS=900\n" +
          "RATE_LIMIT_SIGNUP_GLOBAL_MAX=180\n",
        "",
      )
    const newExampleContent = fs.readFileSync(path.join(REPO_ROOT, "deploy", "env", "server.env.example"), "utf8")

    const vBase = repo.commitFiles(
      { "deploy/env/server.env.example": oldExampleContent },
      "chore: seed baseline server.env.example",
    )
    seedRemoteInitialRelease(fakeServer, repo, vBase.full)

    const ciRunsBySha = new Map()
    const markCiGreen = (fullSha) => {
      ciRunsBySha.set(fullSha, [
        { id: 401, run_number: 40, head_sha: fullSha, event: "push", head_branch: "main", status: "completed", conclusion: "success" },
      ])
    }

    const configPath = path.join(baseDir, "cfg", "deploy.env")
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    const historyPath = path.join(baseDir, "cfg", "history.jsonl")
    const gitCacheDir = path.join(baseDir, "cache", "official.git")
    fs.writeFileSync(
      configPath,
      [
        "TT_DEPLOY_SSH_HOST=fake-prod-alias",
        "TT_DEPLOY_ORIGIN=https://sim.example",
        `TT_DEPLOY_REMOTE_ROOT=${fakeServer.remoteRoot}`,
        `TT_DEPLOY_HISTORY_FILE=${historyPath}`,
        `TT_DEPLOY_GIT_CACHE_DIR=${gitCacheDir}`,
      ].join("\n") + "\n",
    )
    const testOverrides = {
      repoUrl: repo.bareDir,
      sshBin: fakeServer.sshBin,
      ciApiBaseUrl: "http://127.0.0.1:9999",
      webBuildCmd: createFakeWebBuildCmd(),
    }
    const env = { ...process.env, TT_DEPLOY_CONFIG: configPath }
    const fetchImpl = createMockFetch({ fakeServer, ciRunsBySha })

    // Case 1: Other edit to deploy/env/server.env.example (extra variable) -> MUST block
    const vOtherExample = repo.commitFiles(
      {
        "server/src/index.mjs": "export const serverVersion = 2;\n",
        "deploy/env/server.env.example": `${newExampleContent}\nEXTRA_VAR=1\n`,
      },
      "feat: extra env example var",
    )
    markCiGreen(vOtherExample.full)
    const resOther = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(resOther.code, 1)
    assert.match(resOther.stdout, /\[阻断:CONFIG_CHANGED\]/)

    // Case 2: Exact compatible content, but mode changed from 100644 -> 100755 -> MUST block
    writeRel(repo.workDir, "deploy/env/server.env.example", newExampleContent)
    runGit(repo.workDir, ["add", "deploy/env/server.env.example"])
    runGit(repo.workDir, ["update-index", "--chmod=+x", "deploy/env/server.env.example"])
    runGit(repo.workDir, ["commit", "-m", "chore: chmod +x server.env.example"])
    runGit(repo.workDir, ["push", "origin", "main"])
    const vChmodFull = runGit(repo.workDir, ["rev-parse", "HEAD"])
    markCiGreen(vChmodFull)
    const resChmod = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(resChmod.code, 1)
    assert.match(resChmod.stdout, /\[阻断:CONFIG_CHANGED\]/)

    // Case 3: Symlink replacing deploy/env/server.env.example (mode 120000) -> MUST block
    fs.unlinkSync(path.join(repo.workDir, "deploy/env/server.env.example"))
    fs.symlinkSync("../docker-compose.yml", path.join(repo.workDir, "deploy/env/server.env.example"))
    runGit(repo.workDir, ["add", "deploy/env/server.env.example"])
    runGit(repo.workDir, ["commit", "-m", "chore: symlink server.env.example"])
    runGit(repo.workDir, ["push", "origin", "main"])
    const vSymlinkFull = runGit(repo.workDir, ["rev-parse", "HEAD"])
    markCiGreen(vSymlinkFull)
    const resSymlink = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(resSymlink.code, 1)
    assert.match(resSymlink.stdout, /\[阻断:CONFIG_CHANGED\]/)

    // Case 4: Exact compatible server.env.example (restored regular 100644) PLUS real config change (docker-compose.yml) -> MUST block
    fs.unlinkSync(path.join(repo.workDir, "deploy/env/server.env.example"))
    writeRel(repo.workDir, "deploy/env/server.env.example", newExampleContent)
    writeRel(
      repo.workDir,
      "deploy/docker-compose.yml",
      "services:\n  tt-tactics-api:\n    image: ${TT_SERVER_IMAGE}\n    restart: unless-stopped\n",
    )
    runGit(repo.workDir, ["add", "deploy/env/server.env.example", "deploy/docker-compose.yml"])
    runGit(repo.workDir, ["commit", "-m", "chore: compatible example plus compose change"])
    runGit(repo.workDir, ["push", "origin", "main"])
    const vComposeFull = runGit(repo.workDir, ["rev-parse", "HEAD"])
    markCiGreen(vComposeFull)
    const resCompose = await execCli({ argv: ["deploy"], env, stdinText: "DEPLOY\n", fetchImpl, testOverrides })
    assert.equal(resCompose.code, 1)
    assert.match(resCompose.stdout, /\[阻断:CONFIG_CHANGED\]/)
    assert.match(resCompose.stdout, /deploy\/docker-compose\.yml/)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})
