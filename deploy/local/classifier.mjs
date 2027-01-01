/**
 * Change classifier and deployment/rollback planner for the independent self-hosted site.
 *
 * Design principles:
 * - Track frontend (web) and backend (server) independently.
 * - Shared authentication and engine files (`lib/auth/username.mjs`, `lib/table-tennis/*.mjs`, excluding tests/audits) trigger BOTH web and backend.
 * - Docs, tests, CI workflows, GitHub Pages / ChatGPT Site only files do NOT trigger deployment.
 * - Local deploy tooling (`deploy/local/**`, `deploy/scripts/tt-deploy`, `deploy/test/**`) is classified as
 *   `tooling` so introducing or updating the tool itself does NOT false-positive as a runtime config change.
 * - Runtime config/infra files (`deploy/docker-compose.yml`, `deploy/caddy/**`, `deploy/env/**`,
 *   `deploy/systemd/**`, `deploy/scripts/backup-cron.sh`, `deploy/scripts/switch-web-release.sh`) STOP deploy
 *   by default. Only explicitly verified known-compatible diff entries (exact path, regular file mode
 *   100644 -> 100644, status M, and exact old/new blob hashes) may bypass CONFIG_CHANGED; missing or
 *   failed evidence always fails closed.
 * - Database migrations (`server/drizzle/**`) trigger backend AND require separate explicit migration approval.
 * - Any unrecognized path is classified as `unknown` and conservatively STOPS deploy.
 */

export const CATEGORIES = Object.freeze({
  WEB: "web",
  BACKEND: "backend",
  SHARED: "shared",
  MIGRATION: "migration",
  CONFIG: "config",
  TOOLING: "tooling",
  DOCS: "docs",
  TESTS: "tests",
  CI: "ci",
  OTHER_TARGETS: "other_targets",
  UNKNOWN: "unknown",
})

const EXACT_WEB_FILES = new Set([
  "web/index.html",
  "web/build.mjs",
  "package.json",
  "package-lock.json",
  "app/globals.css",
  "app/court.jsx",
  "app/routine-controls.jsx",
  "app/routine-card.jsx",
  "app/routine-card.css",
  "app/routine-card-canvas.mjs",
  "app/routine-card-state.mjs",
  "app/routine-import.jsx",
  "app/use-preferences.js",
])

const EXACT_BACKEND_FILES = new Set([
  "server/package.json",
  "server/package-lock.json",
  "server/Dockerfile",
])

const EXACT_CONFIG_FILES = new Set([
  "deploy/docker-compose.yml",
  "deploy/scripts/backup-cron.sh",
  "deploy/scripts/switch-web-release.sh",
])

const EXACT_TOOLING_FILES = new Set([
  "deploy/scripts/tt-deploy",
])

const EXACT_OTHER_TARGET_FILES = new Set([
  "app/page.tsx",
  "app/layout.tsx",
  "app/site-workbench.jsx",
  "app/site-routine-storage.mjs",
  "app/chatgpt-auth.ts",
  "drizzle.config.ts",
  "next.config.ts",
  "cloudflare-env.d.ts",
  "components.json",
  "postcss.config.mjs",
  "eslint.config.mjs",
  "tsconfig.json",
  "vite.config.ts",
  ".gitignore",
  ".npmrc",
  "web/dev.mjs",
  "web/preview.mjs",
  "server/.gitignore",
  "server/drizzle.config.mjs",
])

export function normalizeRepoPath(rawPath) {
  return String(rawPath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
}

export function classifyPath(rawPath) {
  const filePath = normalizeRepoPath(rawPath)
  if (!filePath) return CATEGORIES.UNKNOWN

  // 1. Explicit local deploy tooling (must be checked BEFORE generic deploy/ rules)
  if (
    EXACT_TOOLING_FILES.has(filePath) ||
    filePath.startsWith("deploy/local/") ||
    filePath.startsWith("deploy/test/")
  ) {
    return CATEGORIES.TOOLING
  }

  // 2. Markdown docs & docs/ directory (GitHub Pages artifacts + documentation)
  if (filePath.endsWith(".md") || filePath.startsWith("docs/")) {
    return CATEGORIES.DOCS
  }

  // 3. Runtime config / infrastructure files that require manual server intervention
  if (
    EXACT_CONFIG_FILES.has(filePath) ||
    filePath.startsWith("deploy/caddy/") ||
    filePath.startsWith("deploy/env/") ||
    filePath.startsWith("deploy/systemd/")
  ) {
    return CATEGORIES.CONFIG
  }

  // 4. Database migrations (server/drizzle/**) -> backend + separate approval
  if (filePath.startsWith("server/drizzle/")) {
    return CATEGORIES.MIGRATION
  }

  // 5. Tests & offline audit scripts
  if (
    filePath.endsWith(".test.mjs") ||
    filePath.endsWith(".test.js") ||
    filePath.endsWith(".test.ts") ||
    filePath.startsWith("web/test/") ||
    filePath.startsWith("server/test/") ||
    filePath === "lib/table-tennis/scenario-audit.mjs"
  ) {
    return CATEGORIES.TESTS
  }

  // 6. CI workflows (build-only, never deploy)
  if (filePath.startsWith(".github/workflows/")) {
    return CATEGORIES.CI
  }

  // 7. Shared runtime dependencies. Keep other auth paths unknown until reviewed.
  if (
    filePath === "lib/auth/username.mjs" ||
    (filePath.startsWith("lib/table-tennis/") && filePath.endsWith(".mjs"))
  ) {
    return CATEGORIES.SHARED
  }

  // 8. Independent site frontend (web + shared app/rally workbench)
  if (
    EXACT_WEB_FILES.has(filePath) ||
    filePath.startsWith("web/src/") ||
    filePath.startsWith("web/public/") ||
    filePath.startsWith("app/rally/")
  ) {
    return CATEGORIES.WEB
  }

  // 9. Independent site backend
  if (
    EXACT_BACKEND_FILES.has(filePath) ||
    filePath.startsWith("server/src/") ||
    filePath.startsWith("server/scripts/")
  ) {
    return CATEGORIES.BACKEND
  }

  // 10. Other targets / repo-only files unrelated to independent self-hosted site
  if (
    EXACT_OTHER_TARGET_FILES.has(filePath) ||
    filePath.startsWith("pages/") ||
    filePath.startsWith("app/api/") ||
    filePath.startsWith("worker/") ||
    filePath.startsWith("db/") ||
    filePath.startsWith("drizzle/") ||
    filePath.startsWith("scripts/") ||
    filePath.startsWith("deploy/sites/") ||
    filePath.startsWith(".githooks/") ||
    filePath.startsWith("skills/") ||
    filePath.startsWith("examples/") ||
    filePath.startsWith("components/") ||
    filePath.startsWith("hooks/") ||
    filePath.startsWith("public/") ||
    filePath.startsWith("vendor/")
  ) {
    return CATEGORIES.OTHER_TARGETS
  }

  // 11. Anything else: conservative unknown -> STOP
  return CATEGORIES.UNKNOWN
}

export function groupClassifiedFiles(filePaths) {
  const groups = {
    web: [],
    backend: [],
    shared: [],
    migration: [],
    config: [],
    tooling: [],
    docs: [],
    tests: [],
    ci: [],
    other_targets: [],
    unknown: [],
  }
  const seen = new Set()
  for (const raw of filePaths || []) {
    const filePath = normalizeRepoPath(raw)
    if (!filePath || seen.has(filePath)) continue
    seen.add(filePath)
    const cat = classifyPath(filePath)
    groups[cat].push(filePath)
  }
  for (const key of Object.keys(groups)) {
    groups[key].sort()
  }
  return groups
}

export const KNOWN_COMPATIBLE_CONFIG_CHANGES = Object.freeze([
  Object.freeze({
    id: "server-env-example-signup-rate-limit-defaults-pr78",
    path: "deploy/env/server.env.example",
    status: "M",
    oldMode: "100644",
    newMode: "100644",
    oldBlob: "34328000e9100c383513442755793c4188c9189b",
    newBlob: "94e29737a0928cf3509e5b5eb0be80a204ccb090",
    description:
      "PR #78 在 deploy/env/server.env.example 中仅新增 4 个带服务端默认值的可选注册限流示例项",
  }),
])

export function matchKnownCompatibleConfigChange(entry, { allowReverse = false } = {}) {
  if (!entry || typeof entry !== "object") return null
  if (
    typeof entry.path !== "string" ||
    typeof entry.status !== "string" ||
    typeof entry.oldMode !== "string" ||
    typeof entry.newMode !== "string" ||
    typeof entry.oldBlob !== "string" ||
    typeof entry.newBlob !== "string"
  ) {
    return null
  }
  if (!/^[a-f0-9]{40}$/i.test(entry.oldBlob) || !/^[a-f0-9]{40}$/i.test(entry.newBlob)) {
    return null
  }
  const oldBlob = entry.oldBlob.toLowerCase()
  const newBlob = entry.newBlob.toLowerCase()

  for (const rule of KNOWN_COMPATIBLE_CONFIG_CHANGES) {
    if (
      entry.path !== rule.path ||
      entry.status !== rule.status ||
      entry.oldMode !== rule.oldMode ||
      entry.newMode !== rule.newMode
    ) {
      continue
    }
    if (oldBlob === rule.oldBlob && newBlob === rule.newBlob) {
      return rule
    }
    if (allowReverse && oldBlob === rule.newBlob && newBlob === rule.oldBlob) {
      return rule
    }
  }
  return null
}

function partitionConfigFiles(configFiles, diffEntries, { allowReverse = false } = {}) {
  const files = Array.isArray(configFiles) ? configFiles : []
  if (files.length === 0) {
    return { blocking: [], compatible: [] }
  }
  if (!Array.isArray(diffEntries) || diffEntries.length === 0) {
    return { blocking: [...files].sort(), compatible: [] }
  }

  const entriesByPath = new Map()
  for (const entry of diffEntries) {
    if (!entry || typeof entry !== "object" || typeof entry.path !== "string") continue
    const list = entriesByPath.get(entry.path)
    if (list) list.push(entry)
    else entriesByPath.set(entry.path, [entry])
  }

  const blocking = []
  const compatible = []
  for (const filePath of files) {
    const matched = entriesByPath.get(filePath) || []
    if (matched.length === 1 && matchKnownCompatibleConfigChange(matched[0], { allowReverse })) {
      compatible.push(filePath)
    } else {
      blocking.push(filePath)
    }
  }
  blocking.sort()
  compatible.sort()
  return { blocking, compatible }
}

export function planDeploy({
  targetFullSha,
  targetShortSha,
  currentWebFullSha,
  currentBackendFullSha,
  webDiffFiles = [],
  backendDiffFiles = [],
  webDiffEntries = null,
  backendDiffEntries = null,
  webCommits = [],
  backendCommits = [],
}) {
  const sameWebSha = Boolean(currentWebFullSha && currentWebFullSha === targetFullSha)
  const sameBackendSha = Boolean(currentBackendFullSha && currentBackendFullSha === targetFullSha)

  const webGroups = groupClassifiedFiles(sameWebSha ? [] : webDiffFiles)
  const backendGroups = groupClassifiedFiles(sameBackendSha ? [] : backendDiffFiles)

  const webConfigPartition = partitionConfigFiles(webGroups.config, sameWebSha ? [] : webDiffEntries, {
    allowReverse: false,
  })
  const backendConfigPartition = partitionConfigFiles(backendGroups.config, sameBackendSha ? [] : backendDiffEntries, {
    allowReverse: false,
  })
  webGroups.config = webConfigPartition.blocking
  webGroups.compatible_config = webConfigPartition.compatible
  backendGroups.config = backendConfigPartition.blocking
  backendGroups.compatible_config = backendConfigPartition.compatible

  const allConfigFiles = Array.from(new Set([...webGroups.config, ...backendGroups.config])).sort()
  const compatibleConfigFiles = Array.from(
    new Set([...webGroups.compatible_config, ...backendGroups.compatible_config]),
  )
    .filter((f) => !allConfigFiles.includes(f))
    .sort()
  const allUnknownFiles = Array.from(new Set([...webGroups.unknown, ...backendGroups.unknown])).sort()
  const migrationFiles = [...backendGroups.migration]

  const blockingReasons = []

  if (!currentWebFullSha) {
    blockingReasons.push({
      code: "UNKNOWN_REMOTE_WEB_SHA",
      message: "无法将服务器当前前端版本解析为官方仓库提交，保守停止自动发布，请人工核对。",
    })
  }
  if (!currentBackendFullSha) {
    blockingReasons.push({
      code: "UNKNOWN_REMOTE_BACKEND_SHA",
      message: "无法将服务器当前后端版本解析为官方仓库提交，保守停止自动发布，请人工核对。",
    })
  }

  if (allConfigFiles.length > 0) {
    blockingReasons.push({
      code: "CONFIG_CHANGED",
      message: `检测到运行时配置/基础设施变更（${allConfigFiles.join(", ")}），禁止自动覆盖 env/Caddy/Compose/定时备份，请先人工核对服务器配置。`,
      files: allConfigFiles,
    })
  }

  if (allUnknownFiles.length > 0) {
    blockingReasons.push({
      code: "UNKNOWN_FILES",
      message: `检测到未分类路径（${allUnknownFiles.join(", ")}），按保守策略停止发布，请人工确认其影响范围。`,
      files: allUnknownFiles,
    })
  }

  // Determine whether web or backend actually needs deployment
  const webNeedsDeploy =
    !sameWebSha && (webGroups.web.length > 0 || webGroups.shared.length > 0)
  const backendNeedsDeploy =
    !sameBackendSha &&
    (backendGroups.backend.length > 0 || backendGroups.shared.length > 0 || backendGroups.migration.length > 0)

  const requiresMigrationApproval = backendNeedsDeploy && migrationFiles.length > 0

  let action = "deploy"
  let skipReason = null

  if (blockingReasons.length > 0) {
    action = "blocked"
  } else if (sameWebSha && sameBackendSha) {
    action = "skip"
    skipReason = "duplicate_version"
  } else if (!webNeedsDeploy && !backendNeedsDeploy) {
    action = "skip"
    const nonDeployFiles = new Set([
      ...webGroups.docs,
      ...backendGroups.docs,
      ...webGroups.tests,
      ...backendGroups.tests,
      ...webGroups.ci,
      ...backendGroups.ci,
      ...webGroups.tooling,
      ...backendGroups.tooling,
      ...webGroups.other_targets,
      ...backendGroups.other_targets,
      ...compatibleConfigFiles,
    ])
    const onlyDocs =
      compatibleConfigFiles.length === 0 &&
      nonDeployFiles.size > 0 &&
      [...nonDeployFiles].every((f) => classifyPath(f) === CATEGORIES.DOCS)
    skipReason = onlyDocs ? "docs_only" : "no_runtime_changes"
  }

  const components = []
  if (action === "deploy") {
    if (backendNeedsDeploy) components.push("backend")
    if (webNeedsDeploy) components.push("web")
  }

  return {
    action, // "deploy" | "skip" | "blocked"
    skipReason, // null | "duplicate_version" | "docs_only" | "no_runtime_changes"
    targetFullSha,
    targetShortSha,
    currentWebFullSha,
    currentBackendFullSha,
    webNeedsDeploy: action === "deploy" && webNeedsDeploy,
    backendNeedsDeploy: action === "deploy" && backendNeedsDeploy,
    components,
    requiresMigrationApproval,
    migrationFiles,
    compatibleConfigFiles,
    blockingReasons,
    webGroups,
    backendGroups,
    webCommits,
    backendCommits,
  }
}

export function checkRollbackCompatibility({
  currentWebFullSha = null,
  targetWebFullSha = null,
  webDiffFilesBetween = [],
  webDiffEntriesBetween = null,
  currentBackendFullSha = null,
  targetBackendFullSha = null,
  backendDiffFilesBetween = [],
  backendDiffEntriesBetween = null,
  rollbackWeb = false,
  rollbackBackend = false,
}) {
  const compatibleConfigFiles = new Set()

  if (rollbackBackend) {
    if (!currentBackendFullSha || !targetBackendFullSha) {
      return {
        compatible: false,
        reason: "无法解析当前或目标后端提交，禁止执行不确定的回退。",
        blockingFiles: [],
        compatibleConfigFiles: [],
      }
    }
    if (currentBackendFullSha !== targetBackendFullSha) {
      const groups = groupClassifiedFiles(backendDiffFilesBetween)
      if (groups.migration.length > 0) {
        return {
          compatible: false,
          reason: `后端回退区间包含数据库迁移文件（${groups.migration.join(", ")}），本工具仅允许数据库向后兼容的应用层回退，禁止跨迁移回退；如需回退主库请按 deploy/RELEASE-CHECKLIST.md 场景 B 人工操作并保留撤销账本。`,
          blockingFiles: groups.migration,
          compatibleConfigFiles: [],
        }
      }
      const backendConfigPartition = partitionConfigFiles(groups.config, backendDiffEntriesBetween, {
        allowReverse: true,
      })
      if (backendConfigPartition.blocking.length > 0) {
        return {
          compatible: false,
          reason: `后端回退区间包含运行时配置/编排变更（${backendConfigPartition.blocking.join(", ")}），禁止自动跨配置回退，请人工核对。`,
          blockingFiles: backendConfigPartition.blocking,
          compatibleConfigFiles: [],
        }
      }
      for (const f of backendConfigPartition.compatible) compatibleConfigFiles.add(f)
      if (groups.unknown.length > 0) {
        return {
          compatible: false,
          reason: `后端回退区间包含未分类路径（${groups.unknown.join(", ")}），按保守策略禁止自动回退。`,
          blockingFiles: groups.unknown,
          compatibleConfigFiles: [],
        }
      }
    }
  }

  if (rollbackWeb) {
    if (!currentWebFullSha || !targetWebFullSha) {
      return {
        compatible: false,
        reason: "无法解析当前或目标前端提交，禁止执行不确定的回退。",
        blockingFiles: [],
        compatibleConfigFiles: [],
      }
    }
    if (currentWebFullSha !== targetWebFullSha) {
      const webGroups = groupClassifiedFiles(webDiffFilesBetween)
      const webConfigPartition = partitionConfigFiles(webGroups.config, webDiffEntriesBetween, {
        allowReverse: true,
      })
      if (webConfigPartition.blocking.length > 0) {
        return {
          compatible: false,
          reason: `前端回退区间包含运行时配置/编排变更（${webConfigPartition.blocking.join(", ")}），禁止自动跨配置回退，请人工核对。`,
          blockingFiles: webConfigPartition.blocking,
          compatibleConfigFiles: [],
        }
      }
      for (const f of webConfigPartition.compatible) compatibleConfigFiles.add(f)
      if (webGroups.unknown.length > 0) {
        return {
          compatible: false,
          reason: `前端回退区间包含未分类路径（${webGroups.unknown.join(", ")}），按保守策略禁止自动回退。`,
          blockingFiles: webGroups.unknown,
          compatibleConfigFiles: [],
        }
      }
    }
  }

  return {
    compatible: true,
    reason: null,
    blockingFiles: [],
    compatibleConfigFiles: [...compatibleConfigFiles].sort(),
  }
}
