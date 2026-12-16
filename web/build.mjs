import { rm } from "node:fs/promises"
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
