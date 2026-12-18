import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { build } from "vite"

const webRoot = fileURLToPath(new URL("./", import.meta.url))
const publicDir = fileURLToPath(new URL("./public/", import.meta.url))
const defaultOutDir = fileURLToPath(new URL("./dist/", import.meta.url))

function readArg(flag) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : ""
}

function resolveGitSha() {
  const fromEnv = String(process.env.GIT_SHA || "").trim()
  if (fromEnv && /^[a-f0-9]{7,40}$/i.test(fromEnv)) return fromEnv.slice(0, 12)
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: webRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return "unknown"
  }
}

const rawOutDir = readArg("--out-dir") || String(process.env.WEB_OUT_DIR || "").trim()
const outDir = rawOutDir ? path.resolve(rawOutDir) : defaultOutDir

await rm(outDir, { recursive: true, force: true })
await build({
  configFile: false,
  root: webRoot,
  publicDir,
  base: "./",
  plugins: [react()],
  build: {
    outDir,
    emptyOutDir: true,
    assetsDir: "web-assets",
  },
})

// Inject exact built static shell assets into dist/sw.js so first-visit offline reopen works reliably.
const assetsDir = path.join(outDir, "web-assets")
const assetEntries = await readdir(assetsDir).catch(() => [])
const precacheAssets = assetEntries
  .filter((name) => /\.(?:js|css|svg|png|ico|woff2?)$/i.test(name) && !/admin/i.test(name))
  .sort()
  .map((name) => `./web-assets/${name}`)

const swPath = path.join(outDir, "sw.js")
const rawSw = await readFile(swPath, "utf8")
const rawIndexHtml = await readFile(path.join(outDir, "index.html"), "utf8")
const buildHash = createHash("sha256")
  .update(precacheAssets.join("|"))
  .update("\n")
  .update(rawIndexHtml)
  .update("\n")
  .update(rawSw)
  .digest("hex")
  .slice(0, 10)
const injectedSw = rawSw
  .replace("tt-tactics-web-shell-v3", `tt-tactics-web-shell-v3-${buildHash}`)
  .replace("/*__TT_WEB_PRECACHE_ASSETS__*/", precacheAssets.map((item) => JSON.stringify(item)).join(", "))
await writeFile(swPath, injectedSw, "utf8")

// Emit non-sensitive versioned build metadata for atomic static release switching & rollback traceability.
const gitSha = resolveGitSha()
const version = String(process.env.APP_VERSION || "").trim() || `web-${gitSha}-${buildHash}`
const buildMeta = {
  version,
  gitSha,
  buildHash,
  builtAt: new Date().toISOString(),
  assetCount: precacheAssets.length,
}
await writeFile(path.join(outDir, "build-meta.json"), `${JSON.stringify(buildMeta, null, 2)}\n`, "utf8")
