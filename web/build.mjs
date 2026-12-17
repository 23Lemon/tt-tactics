import { createHash } from "node:crypto"
import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { build } from "vite"

const webRoot = fileURLToPath(new URL("./", import.meta.url))
const publicDir = fileURLToPath(new URL("./public/", import.meta.url))
const outDir = fileURLToPath(new URL("./dist/", import.meta.url))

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
const buildHash = createHash("sha256").update(precacheAssets.join("|")).digest("hex").slice(0, 10)
const injectedSw = rawSw
  .replace("tt-tactics-web-shell-v2", `tt-tactics-web-shell-v2-${buildHash}`)
  .replace("/*__TT_WEB_PRECACHE_ASSETS__*/", precacheAssets.map((item) => JSON.stringify(item)).join(", "))
await writeFile(swPath, injectedSw, "utf8")
