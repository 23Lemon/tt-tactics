import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { registerWebServiceWorker } from "../src/pwa.mjs"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))

test("Task 1 CSS source guarantees global --rally-* tokens, fallbacks, cascade order, and state styles", () => {
  const notebookCss = fs.readFileSync(path.join(repoRoot, "app/rally/notebook.css"), "utf8")
  const rallyCss = fs.readFileSync(path.join(repoRoot, "app/rally/rally.css"), "utf8")
  const webCss = fs.readFileSync(path.join(repoRoot, "web/src/web-app.css"), "utf8")
  const adminCss = fs.readFileSync(path.join(repoRoot, "web/src/admin-page.css"), "utf8")
  const mainJsx = fs.readFileSync(path.join(repoRoot, "web/src/main.jsx"), "utf8")
  const indexHtml = fs.readFileSync(path.join(repoRoot, "web/index.html"), "utf8")

  // 1. Core --rally-* tokens must be defined on :root (not scoped solely to .rally-app)
  assert.match(notebookCss, /:root,\s*\.rally-app\s*\{[\s\S]*--rally-accent:\s*#2c5b49/)
  assert.match(rallyCss, /:root\s*\{[\s\S]*--rally-danger:\s*#a83b32/)
  assert.match(webCss, /:root,\s*\.web-shell,\s*\.web-shell dialog\.modal\s*\{[\s\S]*--rally-control-border:/)
  assert.match(adminCss, /\.admin-shell\s*\{[\s\S]*--rally-accent:\s*#2c5b49/)

  // 2. Shared button rules must include explicit fallback colors so they can never collapse to transparent
  assert.match(rallyCss, /\.rally-button\s*\{[\s\S]*border:\s*1\.5px solid var\(--rally-control-border,\s*#[0-9a-f]{6}\)/i)
  assert.match(rallyCss, /\.rally-button\.primary\s*\{[\s\S]*background:\s*var\(--rally-accent,\s*#[0-9a-f]{6}\)/i)
  assert.match(rallyCss, /\.rally-button\.primary:disabled\s*\{[\s\S]*opacity:\s*1/)

  // 3. web-app.css must be imported AFTER WebApp (which pulls rally.css) so standalone overrides win cascade
  const webAppImportIdx = mainJsx.indexOf('import WebApp from "./web-app.jsx"')
  const webCssImportIdx = mainJsx.indexOf('import "./web-app.css"')
  assert.ok(webAppImportIdx >= 0 && webCssImportIdx > webAppImportIdx, "web-app.css must be imported after WebApp/rally.css")

  // 4. Danger button uses higher specificity than .rally-button
  assert.match(webCss, /\.rally-button\.web-danger-btn/)

  // 5. Autofill, focus-visible, disabled, and forced-colors states are explicitly styled
  assert.match(webCss, /:-webkit-autofill/)
  assert.match(webCss, /:focus-visible/)
  assert.match(webCss, /@media \(forced-colors: active\)/)
  assert.match(adminCss, /@media \(forced-colors: active\)/)
  assert.match(indexHtml, /<meta name="color-scheme" content="light">/)
})

test("Task 1 PWA cache update uses v3 shell prefix and updateViaCache: none without touching /admin", async () => {
  const swSource = fs.readFileSync(path.join(repoRoot, "web/public/sw.js"), "utf8")
  const buildSource = fs.readFileSync(path.join(repoRoot, "web/build.mjs"), "utf8")
  assert.match(swSource, /tt-tactics-web-shell-v3/)
  assert.match(buildSource, /rawIndexHtml/)
  assert.match(buildSource, /tt-tactics-web-shell-v3-/)

  let capturedOptions = null
  let updateCalled = false
  const fakeNav = {
    serviceWorker: {
      register: async (_script, options) => {
        capturedOptions = options
        return {
          update: async () => {
            updateCalled = true
          },
        }
      },
    },
  }
  await registerWebServiceWorker({
    nav: fakeNav,
    loc: { hostname: "127.0.0.1", protocol: "http:", pathname: "/" },
    enabled: true,
  })
  assert.deepEqual(capturedOptions, { scope: "./", updateViaCache: "none" })
  assert.equal(updateCalled, true)
})

test("Task 1 compiled production CSS (if built) places web-app overrides after rally.css with :root tokens", () => {
  const assetsDir = path.join(repoRoot, "web/dist/web-assets")
  if (!fs.existsSync(assetsDir)) return
  const indexCssName = fs.readdirSync(assetsDir).find((f) => /^index-.*\.css$/.test(f))
  assert.ok(indexCssName, "Expected built index-*.css in web/dist/web-assets")
  const css = fs.readFileSync(path.join(assetsDir, indexCssName), "utf8")
  const rootIdx = css.indexOf(":root,.rally-app{")
  const btnIdx = css.indexOf(".rally-button{")
  const primaryIdx = css.indexOf(".rally-button.primary{")
  const dangerIdx = css.indexOf(".rally-button.web-danger-btn")
  assert.ok(rootIdx >= 0, "Expected :root,.rally-app token block in production CSS")
  assert.ok(btnIdx >= 0 && primaryIdx > btnIdx, "Expected .rally-button and .rally-button.primary in production CSS")
  assert.ok(dangerIdx > primaryIdx, "Expected .rally-button.web-danger-btn AFTER .rally-button in production CSS")
})
