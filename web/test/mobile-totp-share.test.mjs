import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import QRCode from "qrcode"
import {
  buildWechatInviteMessage,
  copyTextToClipboard,
  resolvePublicSiteUrl,
} from "../src/admin-invite-share.mjs"
import {
  buildLocalTotpQrSvgData,
  parseTotpSetupUri,
} from "../src/admin-totp-qr.mjs"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))

test("Items 1-3 CSS source satisfies mobile touch targets, 2D/3D segmented sizing, and quick-log layout contracts", () => {
  const rallyCss = fs.readFileSync(path.join(repoRoot, "app/rally/rally.css"), "utf8")
  const notebookCss = fs.readFileSync(path.join(repoRoot, "app/rally/notebook.css"), "utf8")
  const routinesCss = fs.readFileSync(path.join(repoRoot, "app/rally/routines.css"), "utf8")
  const webCss = fs.readFileSync(path.join(repoRoot, "web/src/web-app.css"), "utf8")
  const reviewJsx = fs.readFileSync(path.join(repoRoot, "app/rally/routine-review.jsx"), "utf8")
  const quickLogMjs = fs.readFileSync(path.join(repoRoot, "app/rally/quick-log.mjs"), "utf8")

  // Item 1: Topbar single row, library button >= 44px, more button 44x44, account button >= 44px
  assert.match(rallyCss, /\.rally-topbar-inner\s*\{[\s\S]*flex-wrap:\s*nowrap/)
  assert.match(rallyCss, /\.rally-library-button\s*\{[\s\S]*min-height:\s*44px/)
  assert.match(rallyCss, /\.rally-icon-button\s*\{[\s\S]*min-width:\s*44px;[\s\S]*min-height:\s*44px/)
  assert.match(webCss, /\.web-account-button\s*\{[\s\S]*min-width:\s*44px;[\s\S]*min-height:\s*44px/)

  // Item 2: 2D/3D display switch buttons >= 44px, 14px font, increased horizontal padding
  assert.match(
    rallyCss,
    /\.rally-display-switch button\s*\{[\s\S]*min-height:\s*44px;[\s\S]*padding:\s*0 18px;[\s\S]*font-size:\s*14px/,
  )
  assert.doesNotMatch(rallyCss, /\.rally-display-switch button\s*\{\s*padding-inline:\s*[68]px\s*\}/)

  // Item 3: Quick-log 3 equal columns (height >= 48px, font-size 16px), full-width save button, >= 44px selects & rate presets
  assert.match(
    notebookCss,
    /\.notebook-quicklog-pills\s*\{[\s\S]*display:\s*grid;[\s\S]*grid-auto-flow:\s*column;[\s\S]*grid-auto-columns:\s*minmax\(0,\s*1fr\)/,
  )
  assert.match(
    notebookCss,
    /\.notebook-quicklog-pills button\s*\{[\s\S]*min-height:\s*48px;[\s\S]*font-size:\s*16px/,
  )
  assert.match(
    notebookCss,
    /\.notebook-quicklog-tags > \.routine-button\s*\{[\s\S]*width:\s*100%;[\s\S]*min-height:\s*48px/,
  )
  assert.match(notebookCss, /\.notebook-quicklog-target select,\s*\.notebook-practice select\s*\{[\s\S]*min-height:\s*44px/)
  assert.match(notebookCss, /\.notebook-rate-presets button\s*\{[\s\S]*min-height:\s*44px/)
  assert.match(routinesCss, /\.routine-review-numbers select\{[^}]*min-height:44px/)

  // Quick-log statistical isolation remains intact (strictly qualitative rating, never count/attempts)
  assert.match(reviewJsx, /buildQuickLogPayload\(/)
  assert.match(quickLogMjs, /entries:\s*entry\s*\?\s*\[entry\]\s*:\s*\[\]/)
  assert.match(quickLogMjs, /rating,\s*\}\)/)
})

test("Item 4 local TOTP URI parsing and QR vector generation match Microsoft Authenticator RFC 6238 format with zero network use", () => {
  const sampleUri =
    "otpauth://totp/TT-Tactics:admin%40example.test?issuer=TT-Tactics&secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&algorithm=SHA1&digits=6&period=30"

  const parsed = parseTotpSetupUri(sampleUri)
  assert.deepEqual(parsed, {
    otpauthUri: sampleUri,
    secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
    issuer: "TT-Tactics",
    account: "admin@example.test",
    digits: 6,
    period: 30,
    algorithm: "SHA1",
  })

  // Rejects invalid / non-TOTP URIs
  assert.equal(parseTotpSetupUri(""), null)
  assert.equal(parseTotpSetupUri("https://example.com/?secret=JBSWY3DP"), null)
  assert.equal(parseTotpSetupUri("otpauth://hotp/TT:a?secret=JBSWY3DP"), null)
  assert.equal(parseTotpSetupUri("otpauth://totp/TT:a?secret=invalid!secret"), null)

  // Local QR matrix matches QRCode.create module-for-module with 4-module quiet zone
  const svgData = buildLocalTotpQrSvgData(sampleUri)
  assert.ok(svgData)
  const expectedQr = QRCode.create(sampleUri, { errorCorrectionLevel: "M" })
  assert.equal(svgData.moduleCount, expectedQr.modules.size)
  assert.equal(svgData.margin, 4)
  assert.equal(svgData.viewBoxSize, expectedQr.modules.size + 8)
  assert.ok(svgData.pathData.length > 100)

  // Reconstruct module grid from SVG path runs and verify 100% parity with expectedQr.modules
  const reconstructed = Array.from({ length: svgData.moduleCount }, () =>
    new Uint8Array(svgData.moduleCount),
  )
  const runRegex = /M(\d+) (\d+)h(\d+)v1h-\3z/g
  let match
  while ((match = runRegex.exec(svgData.pathData)) !== null) {
    const x = Number(match[1]) - svgData.margin
    const y = Number(match[2]) - svgData.margin
    const len = Number(match[3])
    for (let dx = 0; dx < len; dx += 1) {
      reconstructed[y][x + dx] = 1
    }
  }
  for (let row = 0; row < svgData.moduleCount; row += 1) {
    for (let col = 0; col < svgData.moduleCount; col += 1) {
      assert.equal(
        reconstructed[row][col],
        expectedQr.modules.get(row, col) ? 1 : 0,
        `QR mismatch at (${row}, ${col})`,
      )
    }
  }

  // Static audit: admin TOTP files must NEVER call external QR APIs, console.*, or browser storage
  const qrSource = fs.readFileSync(path.join(repoRoot, "web/src/admin-totp-qr.mjs"), "utf8")
  const adminPageSource = fs.readFileSync(path.join(repoRoot, "web/src/admin-page.jsx"), "utf8")
  assert.doesNotMatch(qrSource, /https?:\/\/|fetch\(|XMLHttpRequest|(?:localStorage|sessionStorage)\s*\.|console\./i)
  assert.doesNotMatch(adminPageSource, /api\.qrserver\.com|chart\.googleapis\.com|quickchart\.io/i)
  assert.doesNotMatch(adminPageSource, /(?:localStorage|sessionStorage)\s*\.|console\.(log|info|debug|warn)/i)
  assert.match(adminPageSource, /clearTotpSetupState/)
  assert.match(adminPageSource, /clearSensitiveMemoryState\(\)/)
})

test("Item 5 public site URL sanitization and WeChat invite message strip /admin and sensitive params", () => {
  assert.equal(
    resolvePublicSiteUrl("https://tt.example.com/admin?token=secret&foo=bar#frag"),
    "https://tt.example.com/",
  )
  assert.equal(
    resolvePublicSiteUrl("https://user:pass@tt.example.com:8443/admin/invites?debug=1#x"),
    "https://tt.example.com:8443/",
  )
  assert.equal(
    resolvePublicSiteUrl({ href: "http://127.0.0.1:4173/admin?key=abc#hash" }),
    "http://127.0.0.1:4173/",
  )
  assert.equal(resolvePublicSiteUrl("javascript:alert(1)"), "")
  assert.equal(resolvePublicSiteUrl(""), "")

  const msg6 = buildWechatInviteMessage({
    code: "AB34CD",
    siteUrl: "https://tt.example.com/admin?secret=leak#token=123",
  })
  assert.ok(msg6.includes("「柠的套路」"))
  assert.ok(msg6.includes("乒乓球发接发技战术分析"))
  assert.ok(msg6.includes("https://tt.example.com/"))
  assert.ok(msg6.includes("AB34CD"))
  assert.ok(msg6.includes("邀请注册"))
  assert.equal(msg6.includes("/admin"), false)
  assert.equal(msg6.includes("secret=leak"), false)
  assert.equal(msg6.includes("token=123"), false)

  // Preserves custom #50 invite code format as-is
  const msgCustom = buildWechatInviteMessage({
    code: "PING88",
    siteUrl: "https://tt.example.com/admin",
  })
  assert.ok(msgCustom.includes("PING88"))
  assert.equal(msgCustom.includes("/admin"), false)
  assert.equal(buildWechatInviteMessage({ code: "   " }), "")
})

test("Item 5 clipboard helper handles success, rejection without false positive, and cleans up fallback DOM", async () => {
  // 1. Primary navigator.clipboard success
  let copiedValue = ""
  const okRes = await copyTextToClipboard("AB34CD", {
    nav: {
      clipboard: {
        writeText: async (text) => {
          copiedValue = text
        },
      },
    },
    doc: null,
  })
  assert.equal(okRes.ok, true)
  assert.equal(copiedValue, "AB34CD")

  // 2. Missing clipboard & no execCommand MUST fail cleanly (never false positive)
  const missingRes = await copyTextToClipboard("AB34CD", { nav: {}, doc: null })
  assert.equal(missingRes.ok, false)
  assert.ok(missingRes.error.includes("失败"))

  // 3. Rejected clipboard + failed execCommand MUST fail AND wipe/remove temp textarea
  let createdNode = null
  let removed = false
  const fakeDoc = {
    body: {
      appendChild(node) {
        createdNode = node
      },
    },
    createElement() {
      return {
        value: "",
        style: {},
        setAttribute() {},
        focus() {},
        select() {},
        setSelectionRange() {},
        remove() {
          removed = true
        },
      }
    },
    execCommand() {
      return false
    },
  }
  const failRes = await copyTextToClipboard("SECRETKEY", {
    nav: {
      clipboard: {
        writeText: async () => {
          throw new Error("Permission denied")
        },
      },
    },
    doc: fakeDoc,
  })
  assert.equal(failRes.ok, false)
  assert.equal(removed, true)
  assert.equal(createdNode.value, "", "Fallback textarea value must be wiped before removal")
})
