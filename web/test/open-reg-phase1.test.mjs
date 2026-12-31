import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  buildExpiredAccountNotice,
  formatExpiredAccountDetail,
  markAccountExpired,
  readLastAccount,
  resolveReloginIdentifier,
  writeActiveAccount,
} from "../src/account-session-store.mjs"
import { createAdminClient } from "../src/admin-client.mjs"
import { createIndexedDbAccountBackend } from "../src/account-cache.mjs"
import { createGuestStore } from "../src/guest-store.mjs"

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)))

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null
    },
    setItem(k, v) {
      map.set(k, String(v))
    },
    removeItem(k) {
      map.delete(k)
    },
  }
}

test("P2-6: expired/locked account notice preserves username, formats identity reliably, and prefills no-email account on re-login", () => {
  const storage = createMemoryStorage()
  writeActiveAccount(
    {
      id: "user-nomail-1",
      name: "直拍球友",
      username: "zhihpai_01",
      email: "",
      pendingEmail: "pending@example.test",
      emailVerified: false,
    },
    { expiresAt: Date.now() + 60_000 },
    storage,
  )
  markAccountExpired("user-nomail-1", storage)
  const last = readLastAccount(storage)
  assert.equal(last.username, "zhihpai_01")

  const notice = buildExpiredAccountNotice({
    accountId: "user-nomail-1",
    primary: last,
    pendingCount: 2,
  })
  assert.equal(notice.username, "zhihpai_01")
  assert.equal(notice.pendingCount, 2)
  assert.equal(resolveReloginIdentifier(notice), "zhihpai_01")
  assert.equal(formatExpiredAccountDetail(notice), "直拍球友（@zhihpai_01）")

  // Fallback when localStorage is cleared/unavailable: still picks username from activeUserRef fallback
  const fallbackNotice = buildExpiredAccountNotice({
    accountId: "user-nomail-1",
    primary: null,
    fallback: { id: "user-nomail-1", name: "", username: "zhihpai_01", email: "" },
    pendingCount: 1,
  })
  assert.equal(resolveReloginIdentifier(fallbackNotice), "zhihpai_01")
  assert.equal(formatExpiredAccountDetail(fallbackNotice), "@zhihpai_01")

  // Legacy email-only account without username falls back to email
  const legacyNotice = buildExpiredAccountNotice({
    accountId: "user-legacy-1",
    primary: { accountId: "user-legacy-1", name: "老球友", username: "", email: "legacy@example.test" },
  })
  assert.equal(resolveReloginIdentifier(legacyNotice), "legacy@example.test")
  assert.equal(formatExpiredAccountDetail(legacyNotice), "老球友（legacy@example.test）")

  // Cross-account isolation: unrelated fallback account must NEVER bleed into notice
  const isolatedNotice = buildExpiredAccountNotice({
    accountId: "user-a",
    primary: null,
    fallback: { id: "user-b", name: "B", username: "other_user", email: "b@example.test" },
  })
  assert.equal(isolatedNotice.username, "")
  assert.equal(isolatedNotice.email, "")
  assert.equal(resolveReloginIdentifier(isolatedNotice), "")
  assert.equal(formatExpiredAccountDetail(isolatedNotice), "原账号")

  // Verify all expiredAccountNotice sites in web-app.jsx propagate username via buildExpiredAccountNotice
  const webAppSrc = fs.readFileSync(path.join(REPO_ROOT, "web", "src", "web-app.jsx"), "utf8")
  const rawSetMatches = [...webAppSrc.matchAll(/setExpiredAccountNotice\(\s*\{/g)]
  assert.equal(rawSetMatches.length, 0, "all setExpiredAccountNotice calls should go through buildExpiredAccountNotice")
  assert.equal(webAppSrc.includes("expiredAccountNotice.name || expiredAccountNotice.email"), false)
  assert.equal(webAppSrc.includes("resolveReloginIdentifier(expiredAccountNotice)"), true)
})

test("P2-1 client: adminClient.listUsers forwards emailStatus filter independently of account status", async () => {
  const seenUrls = []
  const client = createAdminClient({
    fetchImpl: async (url) => {
      seenUrls.push(url)
      return new Response(JSON.stringify({ items: [], totalMatched: 0, summary: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    },
  })

  await client.listUsers({ q: "alice", status: "active", emailStatus: "pending", limit: 20, offset: 0 })
  await client.listUsers({ status: "all", emailStatus: "all", limit: 20, offset: 0 })
  await client.listUsers({ status: "disabled", emailStatus: "unbound", limit: 20, offset: 20 })

  assert.equal(seenUrls[0], "/api/admin/users?q=alice&status=active&emailStatus=pending&limit=20&offset=0")
  assert.equal(seenUrls[1], "/api/admin/users?limit=20&offset=0")
  assert.equal(seenUrls[2], "/api/admin/users?status=disabled&emailStatus=unbound&limit=20&offset=20")
})

test("P3 plain-language copy: user-facing strings no longer expose 'IndexedDB' jargon", async () => {
  const files = [
    "web/src/web-app.jsx",
    "web/src/guest-store.mjs",
    "web/src/account-cache.mjs",
    "pages/storage.mjs",
  ]
  for (const rel of files) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8")
    // Strip comments to check user-facing string literals / JSX text (not code identifiers like createIndexedDbAccountBackend)
    const noComments = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
    assert.equal(/IndexedDB/.test(noComments), false, `${rel} should not contain user-facing IndexedDB wording`)
  }

  // Runtime check when indexedDB is unavailable
  const noIdbGuest = createGuestStore({ idbFactory: null })
  await assert.rejects(
    () => noIdbGuest.listRoutines(),
    (err) => err instanceof Error && !/IndexedDB/i.test(err.message) && err.message.includes("本地数据存储"),
  )

  const noIdbCache = createIndexedDbAccountBackend({ accountId: "u1", idbFactory: null })
  await assert.rejects(
    () => noIdbCache.listQueue(),
    (err) => err instanceof Error && !/IndexedDB/i.test(err.message) && err.message.includes("本地数据存储"),
  )
})

test("P3 cloud delete copy: independent site cloud shows 30-day trash hint while guest/Pages/Site keep permanent-delete copy", () => {
  const webAppSrc = fs.readFileSync(path.join(REPO_ROOT, "web", "src", "web-app.jsx"), "utf8")
  const managerSrc = fs.readFileSync(path.join(REPO_ROOT, "app", "rally", "routine-manager.jsx"), "utf8")
  const pagesSrc = fs.readFileSync(path.join(REPO_ROOT, "pages", "main.jsx"), "utf8")
  const siteSrc = fs.readFileSync(path.join(REPO_ROOT, "app", "site-workbench.jsx"), "utf8")

  // RoutineManager DeleteDialog defaults to standard permanent-delete copy when storageCopy.deleteHint is absent
  assert.match(managerSrc, /const deleteHint = storageCopy\?\.deleteHint \?\? "这条套路和实战记录将一同删除。需要留存时可先导出整本备份。"/)
  assert.match(managerSrc, /const deleteActionLabel = storageCopy\?\.deleteActionLabel \?\? "确认删除"/)
  assert.match(managerSrc, /<DeleteDialog[\s\S]*storageCopy=\{storageCopy\}/)

  // Independent site cloud branch supplies 30-day trash hint, guest branch omits deleteHint
  const buildCopyBlock = webAppSrc.slice(
    webAppSrc.indexOf("function buildStorageCopy("),
    webAppSrc.indexOf("function summarizeGuestData("),
  )
  const guestReturn = buildCopyBlock.slice(buildCopyBlock.lastIndexOf("return {"))
  assert.match(buildCopyBlock, /deleteHint:.*30 天回收站/)
  assert.equal(guestReturn.includes("30 天回收站"), false, "independent site guest mode must not claim 30-day trash")
  assert.equal(pagesSrc.includes("30 天回收站"), false)
  assert.equal(siteSrc.includes("30 天回收站"), false)
})

test("P2-8: DeleteDialog, CategoryDialog, RoutineNoteCard, RoutineMetadataForm, and reorderPlan have synchronous double-submit & unmount guards", () => {
  const managerSrc = fs.readFileSync(path.join(REPO_ROOT, "app", "rally", "routine-manager.jsx"), "utf8")
  const detailSrc = fs.readFileSync(path.join(REPO_ROOT, "app", "rally", "notebook-detail.jsx"), "utf8")

  const categoryBlock = managerSrc.slice(
    managerSrc.indexOf("function CategoryDialog("),
    managerSrc.indexOf("function DeleteDialog("),
  )
  assert.match(categoryBlock, /const submittingRef = useRef\(false\)/)
  assert.match(categoryBlock, /if \(submittingRef\.current\) return/)
  assert.match(categoryBlock, /const mountedRef = useRef\(true\)/)
  assert.match(categoryBlock, /if \(!mountedRef\.current\) return/)

  const deleteBlock = managerSrc.slice(
    managerSrc.indexOf("function DeleteDialog("),
    managerSrc.indexOf("function SignInRoutineDialog("),
  )
  assert.match(deleteBlock, /const submittingRef = useRef\(false\)/)
  assert.match(deleteBlock, /if \(submittingRef\.current\) return/)
  assert.match(deleteBlock, /const mountedRef = useRef\(true\)/)
  assert.match(deleteBlock, /if \(!mountedRef\.current\) return/)

  const noteCardBlock = detailSrc.slice(
    detailSrc.indexOf("function RoutineNoteCard("),
    detailSrc.indexOf("function RoutineMetadataForm("),
  )
  assert.match(noteCardBlock, /const submittingRef = useRef\(false\)/)
  assert.match(noteCardBlock, /if \(submittingRef\.current\) return/)
  assert.match(noteCardBlock, /const mountedRef = useRef\(true\)/)
  assert.match(noteCardBlock, /if \(!mountedRef\.current\) return/)

  const metadataBlock = detailSrc.slice(
    detailSrc.indexOf("function RoutineMetadataForm("),
    detailSrc.indexOf("function useNotebookPlayback("),
  )
  assert.match(metadataBlock, /const submittingRef = useRef\(false\)/)
  assert.match(metadataBlock, /if \(submittingRef\.current\) return/)
  assert.match(metadataBlock, /const mountedRef = useRef\(true\)/)
  assert.match(metadataBlock, /if \(!mountedRef\.current\) return/)

  const reorderBlock = detailSrc.slice(
    detailSrc.indexOf("async function reorderPlan("),
    detailSrc.indexOf("const activeRouteIndex ="),
  )
  assert.match(detailSrc, /const detailMountedRef = useRef\(true\)/)
  assert.match(detailSrc, /const reorderingRef = useRef\(false\)/)
  assert.match(reorderBlock, /if \(reorderingRef\.current\) return/)
  assert.match(reorderBlock, /if \(!detailMountedRef\.current\) return/)
})
