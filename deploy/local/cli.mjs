import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import {
  CATEGORIES,
  checkRollbackCompatibility,
  classifyPath,
  normalizeRepoPath,
  planDeploy,
} from "./classifier.mjs"
import { loadDeployConfig } from "./config.mjs"
import {
  diffFileEntriesInCache,
  diffFilesInCache,
  ensureOfficialGitCache,
  extractArchiveFromCache,
  listCommitsInCache,
  resolveCommitInCache,
  verifyPushCiSuccess,
} from "./git-ci.mjs"
import {
  appendLocalHistory,
  findPairedRollbackTarget,
  mergeHistories,
  readLocalHistory,
  sanitizeErrorSummary,
} from "./history.mjs"
import {
  acquireRemoteLock,
  appendRemoteHistory,
  createRemoteTempDir,
  inspectRemoteState,
  prepareBackendOnRemote,
  prepareWebOnRemote,
  readRemoteHistory,
  releaseRemoteLock,
  removeRemoteTempDir,
  rollbackWebRelease,
  runRemoteMigration,
  runRemoteSqliteHotBackup,
  switchBackendContainer,
  switchWebRelease,
  uploadFileWithChecksum,
  verifyPostDeploy,
} from "./remote.mjs"

export function parseCliArgs(argv = []) {
  const flags = {}
  const positionals = []
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith("--")) {
      positionals.push(token)
      continue
    }
    const eqIdx = token.indexOf("=")
    let rawKey
    let value
    if (eqIdx > 2) {
      rawKey = token.slice(2, eqIdx)
      value = token.slice(eqIdx + 1)
    } else {
      rawKey = token.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("--")) {
        value = next
        i += 1
      } else {
        value = "true"
      }
    }
    const camelKey = rawKey.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
    flags[camelKey] = value
  }
  const command = positionals[0] || "deploy"
  return { command, positionals: positionals.slice(1), flags }
}

function createRunId() {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
  return `${stamp}-${randomBytes(3).toString("hex")}`
}

function createPrompter({ input = process.stdin, output = process.stdout } = {}) {
  let rl = null
  const pendingLines = []
  const waiters = []
  let closed = false

  function ensureOpen() {
    if (rl || closed) return
    rl = readline.createInterface({ input, output: null, terminal: false })
    rl.on("line", (line) => {
      if (waiters.length > 0) {
        const resolve = waiters.shift()
        resolve(line.trim())
      } else {
        pendingLines.push(line.trim())
      }
    })
    rl.on("close", () => {
      closed = true
      while (waiters.length > 0) {
        const resolve = waiters.shift()
        resolve("")
      }
    })
  }

  return {
    async ask(question) {
      output.write(question)
      if (pendingLines.length > 0) {
        return pendingLines.shift()
      }
      if (closed || input.readableEnded) {
        return ""
      }
      ensureOpen()
      return new Promise((resolve) => {
        waiters.push(resolve)
      })
    },
    close() {
      closed = true
      if (rl) {
        rl.close()
        rl = null
      }
    },
  }
}

function createCleanBuildEnv(extra = {}) {
  const clean = { ...process.env }
  // Strip sensitive credentials from isolated build subprocesses
  delete clean.GITHUB_TOKEN
  delete clean.GH_TOKEN
  delete clean.SSH_AUTH_SOCK
  delete clean.NPM_TOKEN
  delete clean.RESEND_API_KEY
  delete clean.AUTH_SECRET
  return { ...clean, ...extra }
}

function formatCommitList(commits, maxItems = 12) {
  if (!commits || commits.length === 0) return ["  （无新增提交）"]
  const lines = []
  const prSet = new Set()
  for (const c of commits.slice(0, maxItems)) {
    for (const pr of c.prNumbers || []) prSet.add(`#${pr}`)
    lines.push(`  - ${c.shortHash} (${c.date}) ${c.subject}`)
  }
  if (commits.length > maxItems) {
    lines.push(`  ... 其余 ${commits.length - maxItems} 条提交省略`)
  }
  if (prSet.size > 0) {
    lines.push(`  涉及 PR：${[...prSet].join(", ")}`)
  }
  return lines
}

function formatPlanSummary(plan, remote, ciResult, precheckErrors = []) {
  const lines = []
  lines.push("========================================")
  lines.push("TT-Tactics 独立自托管站发布计划")
  lines.push("========================================")
  lines.push(`目标提交 (official main)：${plan.targetFullSha} (${plan.targetShortSha})`)
  lines.push(`Push CI 门禁：${ciResult.ok ? "通过" : ciResult.unavailable ? "无法核验" : "未通过"} — ${ciResult.message}`)
  lines.push(`当前线上前端：${remote.webShortSha || "未知"} (${remote.webReleaseId || "无软链"})`)
  lines.push(
    `当前线上后端：${remote.backendShortSha || "未知"} (${remote.containerImage || "无容器"}, status=${remote.containerStatus || "?"}, health=${remote.containerHealth || "?"})`,
  )
  lines.push(`容器运行 UID:GID：${remote.appUid ?? "未知"}:${remote.appGid ?? "未知"}`)
  lines.push(`磁盘可用空间：${remote.diskFreeMb ?? "未知"} MB`)
  lines.push("")

  if (plan.webCommits.length > 0) {
    lines.push("前端待发布提交：")
    lines.push(...formatCommitList(plan.webCommits))
  }
  if (plan.backendCommits.length > 0 && plan.currentBackendFullSha !== plan.currentWebFullSha) {
    lines.push("后端待发布提交：")
    lines.push(...formatCommitList(plan.backendCommits))
  } else if (plan.backendCommits.length > 0 && plan.webCommits.length === 0) {
    lines.push("后端待发布提交：")
    lines.push(...formatCommitList(plan.backendCommits))
  }

  lines.push("")
  lines.push("变更分类：")
  const showGroup = (label, files) => {
    if (files.length > 0) {
      lines.push(`  - ${label} (${files.length})：${files.slice(0, 8).join(", ")}${files.length > 8 ? " ..." : ""}`)
    }
  }
  showGroup("前端 (web/rally/app 共享 UI)", plan.webGroups.web)
  showGroup("后端 (server)", plan.backendGroups.backend)
  showGroup(
    "共享代码 (用户名校验、球路引擎 -> 前后端)",
    Array.from(new Set([...plan.webGroups.shared, ...plan.backendGroups.shared])),
  )
  showGroup("数据库迁移 (server/drizzle -> 需单独批准)", plan.migrationFiles)
  showGroup(
    "运行时配置/编排 (阻断)",
    Array.from(new Set([...plan.webGroups.config, ...plan.backendGroups.config])),
  )
  showGroup(
    "已知兼容配置示例差异 (已校验放行)",
    plan.compatibleConfigFiles || [],
  )
  showGroup(
    "未分类路径 (保守阻断)",
    Array.from(new Set([...plan.webGroups.unknown, ...plan.backendGroups.unknown])),
  )
  showGroup(
    "本地部署工具 (不误报配置)",
    Array.from(new Set([...plan.webGroups.tooling, ...plan.backendGroups.tooling])),
  )
  showGroup("文档 (跳过)", Array.from(new Set([...plan.webGroups.docs, ...plan.backendGroups.docs])))
  showGroup(
    "测试/CI/其他站点 (跳过)",
    Array.from(
      new Set([
        ...plan.webGroups.tests,
        ...plan.backendGroups.tests,
        ...plan.webGroups.ci,
        ...plan.backendGroups.ci,
        ...plan.webGroups.other_targets,
        ...plan.backendGroups.other_targets,
      ]),
    ),
  )

  lines.push("")
  if (!ciResult.ok) {
    lines.push(`  [阻断:${ciResult.unavailable ? "CI_UNVERIFIED" : "CI_NOT_GREEN"}] ${ciResult.message}`)
  }
  if (!ciResult.ok || plan.action === "blocked" || precheckErrors.length > 0) {
    lines.push("结论：阻止发布（STOP）")
    for (const r of plan.blockingReasons) {
      lines.push(`  [阻断:${r.code}] ${r.message}`)
    }
  } else if (plan.action === "skip") {
    const reasonText =
      plan.skipReason === "duplicate_version"
        ? "前后端均已是目标版本，重复部署自动跳过。"
        : plan.skipReason === "docs_only"
          ? "仅包含文档变更，无需部署或重启。"
          : "不包含独立站前后端运行时变更，无需部署或重启。"
    lines.push(`结论：跳过发布（${plan.skipReason}）— ${reasonText}`)
  } else {
    const parts = []
    if (plan.backendNeedsDeploy) parts.push("后端（热备 -> 镜像构建 -> 容器切换）")
    if (plan.webNeedsDeploy) parts.push("前端（隔离构建 -> 原子切换）")
    if (!plan.backendNeedsDeploy && plan.webNeedsDeploy) {
      parts.push("（纯前端变更，不重启后端容器）")
    }
    lines.push(`结论：待发布组件 — ${parts.join(" + ")}`)
    if (plan.requiresMigrationApproval) {
      lines.push(`注意：包含数据库迁移（${plan.migrationFiles.join(", ")}），写库前须单独人工批准！`)
    }
  }

  if (precheckErrors.length > 0) {
    lines.push("")
    lines.push("只读服务器预检阻断项：")
    for (const e of precheckErrors) {
      lines.push(`  [预检阻断] ${e}`)
    }
  }
  lines.push("========================================")
  return lines.join("\n")
}

function buildIsolatedWebArtifact({ config, gitCacheDir, targetFullSha, targetShortSha, workDir }) {
  const srcDir = path.join(workDir, "web-src")
  const distDir = path.join(workDir, "web-dist")
  extractArchiveFromCache(gitCacheDir, targetFullSha, srcDir)

  const buildEnv = createCleanBuildEnv({
    GIT_SHA: targetFullSha,
    APP_VERSION: targetShortSha,
    WEB_OUT_DIR: distDir,
  })

  if (config.webBuildCmd) {
    execFileSync("sh", ["-c", config.webBuildCmd], {
      cwd: srcDir,
      env: buildEnv,
      stdio: ["ignore", "pipe", "pipe"],
    })
  } else {
    execFileSync("npm", ["ci", "--no-audit", "--no-fund"], {
      cwd: srcDir,
      env: buildEnv,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 50 * 1024 * 1024,
    })
    execFileSync("node", ["web/build.mjs", "--out-dir", distDir], {
      cwd: srcDir,
      env: buildEnv,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 50 * 1024 * 1024,
    })
  }

  const metaPath = path.join(distDir, "build-meta.json")
  if (!fs.existsSync(metaPath)) {
    throw new Error("隔离构建产物缺少 build-meta.json")
  }
  const buildMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"))
  const builtSha = String(buildMeta?.gitSha || "").slice(0, 7).toLowerCase()
  if (builtSha !== targetShortSha.toLowerCase()) {
    throw new Error(`隔离构建产物 build-meta.json gitSha 不匹配：期望 ${targetShortSha}，实际 ${buildMeta?.gitSha || "empty"}`)
  }
  const tarPath = path.join(workDir, `web-${targetShortSha}.tar.gz`)
  execFileSync("tar", ["-czf", tarPath, "-C", distDir, "."], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  return { tarPath, buildMeta }
}

function buildIsolatedBackendArtifact({ gitCacheDir, targetFullSha, targetShortSha, workDir }) {
  const srcDir = path.join(workDir, "backend-src")
  extractArchiveFromCache(gitCacheDir, targetFullSha, srcDir, ["deploy", "server", "lib"])
  const tarPath = path.join(workDir, `backend-${targetShortSha}.tar.gz`)
  execFileSync("tar", ["-czf", tarPath, "-C", srcDir, "deploy", "server", "lib"], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  return { tarPath }
}

function resolveSwitchScriptPath(config, { backendSwitched, targetShortSha, currentBackendShortSha }) {
  if (backendSwitched && targetShortSha) {
    return `${config.remoteRoot}/app/${targetShortSha}/deploy/scripts/switch-web-release.sh`
  }
  if (currentBackendShortSha) {
    return `${config.remoteRoot}/app/${currentBackendShortSha}/deploy/scripts/switch-web-release.sh`
  }
  return `${config.remoteRoot}/app/deploy/scripts/switch-web-release.sh`
}

function validatePrechecks(config, remote, { needsBackend, needsWeb }) {
  const errors = []
  if (!remote.tools.sha256sum) errors.push("远端缺少 sha256sum 命令。")
  if (!remote.loopbackHealthOk) errors.push("部署前远端回环 /api/health 未通过，请先排查线上服务健康。")
  if (remote.lockExists) {
    errors.push(`远端存在未释放的部署锁（${remote.lockInfo || "无详情"}），拒绝并发执行。`)
  }

  const requiredMb = needsBackend ? config.minDiskFreeMb : config.minWebDiskFreeMb
  if (remote.diskFreeMb === null || remote.diskFreeMb < requiredMb) {
    errors.push(`远端磁盘可用空间不足：当前 ${remote.diskFreeMb ?? "未知"} MB，至少需要 ${requiredMb} MB。`)
  }

  if (needsWeb && !remote.tools.sudoNoPass) {
    errors.push("远端 deploy 用户无法无密码执行 sudo -n，无法原子切换 root 管理的 /srv/tt-tactics/web。")
  }

  if (needsBackend) {
    if (!remote.tools.docker) errors.push("远端缺少 docker 命令。")
    if (!remote.tools.sqlite3) errors.push("远端缺少 sqlite3 命令，无法在无宿主 node 环境下执行在线热备。")
    if (!remote.hasDb) errors.push("远端缺少主库 /srv/tt-tactics/data/tt-tactics.sqlite。")
    if (!remote.hasLedger) errors.push("远端缺少独立撤销账本 /srv/tt-tactics/data/revocation-ledger.sqlite。")
    if (!remote.hasEnv) errors.push("远端缺少 /srv/tt-tactics/env/server.env。")
    if (!remote.appUid || !remote.appGid || remote.appUid <= 0 || remote.appGid <= 0) {
      errors.push(
        `无法从现有运行容器获取有效的非 root APP_UID/APP_GID（当前检测到 ${remote.appUid}:${remote.appGid}），禁止默认回退为 1000。`,
      )
    }
  }
  return errors
}

function assertSnapshotUnchanged(before, after) {
  const diffs = []
  if (before.webShortSha !== after.webShortSha || before.webReleaseId !== after.webReleaseId) {
    diffs.push(`前端 ${before.webReleaseId || before.webShortSha} -> ${after.webReleaseId || after.webShortSha}`)
  }
  if (before.backendShortSha !== after.backendShortSha || before.containerImage !== after.containerImage) {
    diffs.push(`后端 ${before.containerImage || before.backendShortSha} -> ${after.containerImage || after.backendShortSha}`)
  }
  if (before.appUid !== after.appUid || before.appGid !== after.appGid) {
    diffs.push(`UID:GID ${before.appUid}:${before.appGid} -> ${after.appUid}:${after.appGid}`)
  }
  if (diffs.length > 0) {
    throw new Error(`加锁后检测到服务器线上状态在确认期间已发生变化（${diffs.join("；")}），已安全中止，请重新运行 preview/deploy。`)
  }
}

function inspectConfigDiffEntriesSafe(
  gitCacheDir,
  fromSha,
  toSha,
  diffFiles,
  diffEntriesImpl = diffFileEntriesInCache,
) {
  if (!fromSha || !toSha || fromSha === toSha) return []
  const configPaths = Array.from(
    new Set((diffFiles || []).map(normalizeRepoPath).filter((p) => classifyPath(p) === CATEGORIES.CONFIG)),
  )
  if (configPaths.length === 0) return []
  try {
    const entries = diffEntriesImpl(gitCacheDir, fromSha, toSha, configPaths)
    return Array.isArray(entries) ? entries : []
  } catch {
    // Fail-closed: if git evidence cannot be obtained or parsed, treat config changes as unverified blockers.
    return []
  }
}

async function gatherStateAndPlan(
  config,
  { fetchImpl = globalThis.fetch, diffEntriesImpl = diffFileEntriesInCache } = {},
) {
  const official = ensureOfficialGitCache({
    repoUrl: config.repoUrl,
    gitCacheDir: config.gitCacheDir,
  })
  const ciResult = await verifyPushCiSuccess({
    githubRepo: config.githubRepo,
    workflowFile: config.workflowFile,
    fullSha: official.fullSha,
    ciApiBaseUrl: config.ciApiBaseUrl,
    githubToken: config.githubToken,
    fetchImpl,
  })
  const remote = inspectRemoteState(config)
  const currentWebFullSha = resolveCommitInCache(config.gitCacheDir, remote.webShortSha)
  const currentBackendFullSha = resolveCommitInCache(config.gitCacheDir, remote.backendShortSha)

  const webDiffFiles = currentWebFullSha
    ? diffFilesInCache(config.gitCacheDir, currentWebFullSha, official.fullSha)
    : []
  const backendDiffFiles = currentBackendFullSha
    ? diffFilesInCache(config.gitCacheDir, currentBackendFullSha, official.fullSha)
    : []
  const webDiffEntries = inspectConfigDiffEntriesSafe(
    config.gitCacheDir,
    currentWebFullSha,
    official.fullSha,
    webDiffFiles,
    diffEntriesImpl,
  )
  const backendDiffEntries = inspectConfigDiffEntriesSafe(
    config.gitCacheDir,
    currentBackendFullSha,
    official.fullSha,
    backendDiffFiles,
    diffEntriesImpl,
  )
  const webCommits = currentWebFullSha
    ? listCommitsInCache(config.gitCacheDir, currentWebFullSha, official.fullSha)
    : []
  const backendCommits = currentBackendFullSha
    ? listCommitsInCache(config.gitCacheDir, currentBackendFullSha, official.fullSha)
    : []

  const plan = planDeploy({
    targetFullSha: official.fullSha,
    targetShortSha: official.shortSha,
    currentWebFullSha,
    currentBackendFullSha,
    webDiffFiles,
    backendDiffFiles,
    webDiffEntries,
    backendDiffEntries,
    webCommits,
    backendCommits,
  })

  return { official, ciResult, remote, plan }
}

function recordHistory(config, record) {
  appendLocalHistory(config.localHistoryPath, record)
  appendRemoteHistory(config, record)
}

function printHelp(output) {
  output.write(`tt-deploy — TT-Tactics 独立自托管站本机一键部署工具

用法：
  tt-deploy status                   只读查看服务器当前状态与官方 main 差异
  tt-deploy preview                  只读预览待发布变更、PR 列表、分类与实际只读预检阻断项
  tt-deploy deploy                   发布最新已过 push CI 的官方 main（需人工确认）
  tt-deploy rollback [选项]          回退至兼容的前后端版本（需单独确认；不动 DB/账本/env/Caddy/systemd）
  tt-deploy history [--limit N]      只读查看远端与本地发布/回退历史（含部分失败记录）
  tt-deploy help                     显示本帮助

常用选项：
  --config <path>                    指定本地配置文件路径（默认 ~/.config/tt-tactics/deploy.env）
  --ssh-host <alias>                 覆盖本机 ~/.ssh/config 别名
  --origin <https://...>             覆盖线上 HTTPS Origin
  --to <7位SHA>                      rollback 时同时指定前后端目标版本
  --web <7位SHA或releaseId>          rollback 时单独指定前端目标版本
  --backend <7位SHA>                 rollback 时单独指定后端目标版本
  --limit <N>                        history 显示条数（默认 20）
`)
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    env = process.env,
    input = process.stdin,
    output = process.stdout,
    errorOutput = process.stderr,
    fetchImpl = globalThis.fetch,
    testOverrides = null,
  } = {},
) {
  const { command, flags } = parseCliArgs(argv)
  if (command === "help" || flags.help) {
    printHelp(output)
    return 0
  }

  let config
  try {
    config = loadDeployConfig({ cliFlags: flags, env, testOverrides })
  } catch (error) {
    errorOutput.write(`[配置错误] ${error.message}\n`)
    errorOutput.write(
      `提示：参考 deploy/local/deploy.env.example 在 ~/.config/tt-tactics/deploy.env 配置 TT_DEPLOY_SSH_HOST 与 TT_DEPLOY_ORIGIN。\n`,
    )
    return 2
  }

  // ==================== HISTORY (Read-only) ====================
  if (command === "history") {
    const limit = Math.max(1, Number(flags.limit || 20) || 20)
    let remoteItems = []
    let remoteErr = null
    try {
      remoteItems = readRemoteHistory(config)
    } catch (error) {
      remoteErr = sanitizeErrorSummary(error.message)
    }
    const localItems = readLocalHistory(config.localHistoryPath)
    const merged = mergeHistories(remoteItems, localItems).slice(0, limit)
    output.write("========================================\n")
    output.write("TT-Tactics 部署与回退历史（只读）\n")
    output.write("========================================\n")
    if (remoteErr) {
      output.write(`[提示] 读取远端历史失败，仅展示本地历史：${remoteErr}\n`)
    }
    if (merged.length === 0) {
      output.write("暂无部署历史记录。\n")
      return 0
    }
    for (const item of merged) {
      const comps = Array.isArray(item.components) && item.components.length > 0 ? item.components.join("+") : "-"
      output.write(
        `${item.timestamp} | ${item.action} | ${item.status} | target=${item.targetShortSha || "-"} | web:${item.previousWebSha || "-"}->${item.resultingWebSha || "-"} | backend:${item.previousBackendSha || "-"}->${item.resultingBackendSha || "-"} | comp=${comps}${item.failedStep ? ` | failedStep=${item.failedStep}` : ""}${item.errorSummary ? ` | err=${item.errorSummary}` : ""}\n`,
      )
    }
    return 0
  }

  const diffEntriesImpl =
    typeof testOverrides?.diffFileEntriesInCache === "function"
      ? testOverrides.diffFileEntriesInCache
      : diffFileEntriesInCache

  // ==================== STATUS / PREVIEW (Read-only) ====================
  if (command === "status" || command === "preview" || command === "plan") {
    try {
      const { ciResult, remote, plan } = await gatherStateAndPlan(config, { fetchImpl, diffEntriesImpl })
      const precheckErrors =
        plan.action === "deploy"
          ? validatePrechecks(config, remote, {
              needsBackend: plan.backendNeedsDeploy,
              needsWeb: plan.webNeedsDeploy,
            })
          : []
      output.write(`${formatPlanSummary(plan, remote, ciResult, precheckErrors)}\n`)
      if (command === "status") {
        output.write(`可用前端版本：${remote.webReleases.map((r) => `${r.id}${r.managed ? "" : "(未托管)"}`).join(", ") || "无"}\n`)
        output.write(`可用后端镜像：${remote.dockerImages.join(", ") || "无"}\n`)
        output.write(`远端锁状态：${remote.lockExists ? `已占用 (${remote.lockInfo || ""})` : "空闲"}\n`)
      }
      return 0
    } catch (error) {
      errorOutput.write(`[只读检查失败] ${sanitizeErrorSummary(error.message)}\n`)
      return 1
    }
  }

  // ==================== DEPLOY ====================
  if (command === "deploy") {
    const runId = createRunId()
    let gathered
    try {
      gathered = await gatherStateAndPlan(config, { fetchImpl, diffEntriesImpl })
    } catch (error) {
      errorOutput.write(`[预检失败] ${sanitizeErrorSummary(error.message)}\n`)
      return 1
    }

    const { official, ciResult, remote, plan } = gathered
    const precheckErrors =
      plan.action === "deploy"
        ? validatePrechecks(config, remote, {
            needsBackend: plan.backendNeedsDeploy,
            needsWeb: plan.webNeedsDeploy,
          })
        : []
    output.write(`${formatPlanSummary(plan, remote, ciResult, precheckErrors)}\n`)

    if (!ciResult.ok) {
      errorOutput.write(`[门禁阻断] 官方 main 最新提交 ${official.shortSha} 的 push CI ${ciResult.unavailable ? "无法核验" : "未通过"}，未执行发布。\n`)
      return 1
    }

    if (plan.action === "blocked") {
      errorOutput.write("[发布阻断] 存在上述阻断项，未对服务器执行任何修改。\n")
      return 1
    }

    if (plan.action === "skip") {
      recordHistory(config, {
        runId,
        action: "deploy",
        status: "skipped",
        skipReason: plan.skipReason,
        targetSha: official.fullSha,
        targetShortSha: official.shortSha,
        previousWebSha: remote.webShortSha,
        previousWebReleaseId: remote.webReleaseId,
        previousBackendSha: remote.backendShortSha,
        resultingWebSha: remote.webShortSha,
        resultingWebReleaseId: remote.webReleaseId,
        resultingBackendSha: remote.backendShortSha,
        components: [],
      })
      output.write("[已跳过] 无需发布，已记录跳过历史。\n")
      return 0
    }

    if (precheckErrors.length > 0) {
      errorOutput.write("[服务器预检未通过]\n")
      for (const e of precheckErrors) {
        errorOutput.write(`  - ${e}\n`)
      }
      return 1
    }

    // Human confirmation gate (+ separate migration approval gate)
    const prompter = createPrompter({ input, output })
    let migrationApproved = false
    try {
      const confirmAnswer = await prompter.ask("\n请输入 DEPLOY 确认开始发布（其他任意输入取消）：")
      if (confirmAnswer !== "DEPLOY") {
        output.write("已取消发布，未对服务器做任何修改。\n")
        return 1
      }

      if (plan.requiresMigrationApproval) {
        output.write(`\n[数据库迁移单独批准]\n本次发布包含以下 Drizzle 迁移文件：\n`)
        for (const mf of plan.migrationFiles) {
          output.write(`  - ${mf}\n`)
        }
        output.write("迁移将在 SQLite 在线热备并校验通过后实际写入生产数据库。\n")
        const migAnswer = await prompter.ask("请输入 APPROVE MIGRATION 单独批准数据库迁移（其他任意输入取消）：")
        if (migAnswer !== "APPROVE MIGRATION") {
          output.write("未获得数据库迁移单独批准，已中止发布，未对服务器做任何修改。\n")
          return 1
        }
        migrationApproved = true
      }
    } finally {
      prompter.close()
    }

    // Acquire remote lock
    try {
      acquireRemoteLock(config, { runId, action: "deploy", targetShortSha: official.shortSha })
    } catch (error) {
      errorOutput.write(`[加锁失败] ${sanitizeErrorSummary(error.message)}\n`)
      return 1
    }

    const tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), `tt-deploy-${official.shortSha}-`))
    let remoteTmpDir = null
    let backendSwitchAttempted = false
    let backendSwitched = false
    let webSwitchAttempted = false
    let migrationAttempted = false
    let backupFile = null
    let currentStep = "post_lock_snapshot"
    let resultingWebSha = remote.webShortSha
    let resultingWebReleaseId = remote.webReleaseId
    let resultingBackendSha = remote.backendShortSha

    try {
      // Re-read remote state AFTER acquiring lock and compare with pre-lock snapshot
      const postLockRemote = inspectRemoteState(config)
      assertSnapshotUnchanged(remote, postLockRemote)

      remoteTmpDir = createRemoteTempDir(config)

      // Phase 1: Isolated local build & checksummed upload & remote prepare/build BEFORE any switch
      let remoteWebStageDir = null
      let webBuildHash = ""

      if (plan.webNeedsDeploy) {
        currentStep = "build_web_isolated"
        output.write(`\n[1/准备前端] 正在基于官方提交 ${official.shortSha} 执行隔离构建...\n`)
        const { tarPath, buildMeta } = buildIsolatedWebArtifact({
          config,
          gitCacheDir: config.gitCacheDir,
          targetFullSha: official.fullSha,
          targetShortSha: official.shortSha,
          workDir: tempWorkDir,
        })
        webBuildHash = buildMeta.buildHash || ""

        currentStep = "upload_web"
        output.write("[1/上传前端] 正在校验上传前端构建包...\n")
        const remoteWebTar = `${remoteTmpDir}/web.tar.gz`
        uploadFileWithChecksum(config, tarPath, remoteWebTar)
        const staged = prepareWebOnRemote(config, { remoteTarPath: remoteWebTar, remoteTmpDir })
        remoteWebStageDir = staged.remoteStageDir
      }

      if (plan.backendNeedsDeploy) {
        currentStep = "upload_backend"
        output.write(`\n[2/准备后端] 正在基于官方提交 ${official.shortSha} 打包并校验上传 {deploy,server,lib}...\n`)
        const { tarPath } = buildIsolatedBackendArtifact({
          gitCacheDir: config.gitCacheDir,
          targetFullSha: official.fullSha,
          targetShortSha: official.shortSha,
          workDir: tempWorkDir,
        })
        const remoteBackendTar = `${remoteTmpDir}/backend.tar.gz`
        uploadFileWithChecksum(config, tarPath, remoteBackendTar)

        currentStep = "build_backend_image"
        output.write(
          `[2/构建后端镜像] 正在远端构建 tt-tactics-server:${official.shortSha} (APP_UID=${remote.appUid}, APP_GID=${remote.appGid})...\n`,
        )
        prepareBackendOnRemote(config, {
          remoteTarPath: remoteBackendTar,
          targetShortSha: official.shortSha,
          appUid: remote.appUid,
          appGid: remote.appGid,
          buildDate: new Date().toISOString(),
        })
      }

      // Phase 2: Backend hot backup -> optional migration -> switch
      if (plan.backendNeedsDeploy) {
        currentStep = "sqlite_hot_backup"
        output.write("\n[3/在线热备] 后端升级前强制执行 SQLite 在线热备并校验（保留撤销账本）...\n")
        const backupRes = runRemoteSqliteHotBackup(config, { targetShortSha: official.shortSha })
        backupFile = backupRes.fileName
        output.write(`  热备完成并验证通过：${backupFile} (${backupRes.sizeBytes} bytes, ledgerPreserved=true)\n`)

        if (migrationApproved) {
          currentStep = "run_migration"
          migrationAttempted = true
          output.write("\n[4/执行迁移] 正在运行受控 Drizzle 迁移校验...\n")
          runRemoteMigration(config, {
            targetShortSha: official.shortSha,
            appUid: remote.appUid,
            appGid: remote.appGid,
          })
          output.write("  数据库迁移及完整性检查通过。\n")
        }

        currentStep = "switch_backend"
        backendSwitchAttempted = true
        output.write(`\n[5/切换后端] 正在以版本化镜像 tt-tactics-server:${official.shortSha} 切换容器...\n`)
        switchBackendContainer(config, {
          targetShortSha: official.shortSha,
          appUid: remote.appUid,
          appGid: remote.appGid,
        })
        backendSwitched = true
        resultingBackendSha = official.shortSha
        output.write("  后端容器切换完成且健康检查通过。\n")
      }

      // Phase 3: Web atomic switch
      if (plan.webNeedsDeploy) {
        currentStep = "switch_web"
        webSwitchAttempted = true
        output.write(`\n[6/切换前端] 正在通过 sudo -n 原子切换 /srv/tt-tactics/web...\n`)
        const switchScriptPath = resolveSwitchScriptPath(config, {
          backendSwitched,
          targetShortSha: official.shortSha,
          currentBackendShortSha: remote.backendShortSha,
        })
        const switchRes = switchWebRelease(config, {
          remoteStageDir: remoteWebStageDir,
          targetShortSha: official.shortSha,
          expectedBuildHash: webBuildHash,
          switchScriptPath,
        })
        resultingWebSha = official.shortSha
        resultingWebReleaseId = switchRes.release || official.shortSha
        output.write(`  前端原子切换完成：${JSON.stringify(switchRes)}\n`)
      }

      // Phase 4: Post-deploy verification
      currentStep = "verify_post_deploy"
      output.write("\n[7/发布后核验] 正在核验回环健康、容器版本、HTTPS /api/health、/build-meta.json 与静态资源...\n")
      await verifyPostDeploy(config, {
        expectedWebShortSha: resultingWebSha,
        expectedBackendShortSha: resultingBackendSha,
        port: remote.port,
        fetchImpl,
      })

      recordHistory(config, {
        runId,
        action: "deploy",
        status: "success",
        targetSha: official.fullSha,
        targetShortSha: official.shortSha,
        previousWebSha: remote.webShortSha,
        previousWebReleaseId: remote.webReleaseId,
        previousBackendSha: remote.backendShortSha,
        resultingWebSha,
        resultingWebReleaseId,
        resultingBackendSha,
        stateVerifiedAfterFailure: true,
        components: plan.components,
        migrationApproved,
        migrationAttempted,
        backupFile,
      })

      output.write(`\n[发布成功] 当前线上前端=${resultingWebSha} (${resultingWebReleaseId})，后端=${resultingBackendSha}。\n`)
      return 0
    } catch (error) {
      const anyMutationAttempted = backendSwitchAttempted || webSwitchAttempted || migrationAttempted
      let stateVerifiedAfterFailure = true
      let actualWebSha = resultingWebSha
      let actualWebReleaseId = resultingWebReleaseId
      let actualBackendSha = resultingBackendSha

      if (anyMutationAttempted) {
        try {
          const observed = inspectRemoteState(config)
          actualWebSha = observed.webShortSha || "unknown"
          actualWebReleaseId = observed.webReleaseId || null
          actualBackendSha = observed.backendShortSha || "unknown"
        } catch {
          stateVerifiedAfterFailure = false
          actualWebSha = "unknown"
          actualWebReleaseId = null
          actualBackendSha = "unknown"
        }
      }

      const webChanged =
        !stateVerifiedAfterFailure ||
        actualWebSha !== remote.webShortSha ||
        actualWebReleaseId !== remote.webReleaseId
      const backendChanged = !stateVerifiedAfterFailure || actualBackendSha !== remote.backendShortSha
      const isPartial = anyMutationAttempted || webChanged || backendChanged

      let rollbackHint
      if (migrationAttempted) {
        rollbackHint = `数据库迁移已尝试执行，严禁直接执行应用层安全回退；请核查服务器状态，必要时使用热备 ${backupFile || "(见 backups 目录)"} 按 deploy/RELEASE-CHECKLIST.md 场景 B 人工恢复并保留独立撤销账本。`
      } else if (!stateVerifiedAfterFailure) {
        rollbackHint = "失败后无法重读服务器实际状态（网络或 SSH 中断），请先执行 tt-deploy status 核实线上前后端实际版本后再决定是否回退。"
      } else if (isPartial) {
        const rollbackParts = ["tt-deploy rollback"]
        if (webChanged && (remote.webReleaseId || remote.webShortSha)) {
          rollbackParts.push(`--web ${remote.webReleaseId || remote.webShortSha}`)
        }
        if (backendChanged && remote.backendShortSha) {
          rollbackParts.push(`--backend ${remote.backendShortSha}`)
        }
        rollbackHint = rollbackParts.length > 1 ? rollbackParts.join(" ") : "请先执行 tt-deploy status 核实线上实际状态。"
      } else {
        rollbackHint = "尚未切换线上版本，无需回退。"
      }

      const safeErr = sanitizeErrorSummary(error.message)
      recordHistory(config, {
        runId,
        action: "deploy",
        status: isPartial ? "partial_failure" : "failed",
        targetSha: official.fullSha,
        targetShortSha: official.shortSha,
        previousWebSha: remote.webShortSha,
        previousWebReleaseId: remote.webReleaseId,
        previousBackendSha: remote.backendShortSha,
        resultingWebSha: actualWebSha,
        resultingWebReleaseId: actualWebReleaseId,
        resultingBackendSha: actualBackendSha,
        stateVerifiedAfterFailure,
        components: plan.components,
        migrationApproved,
        migrationAttempted,
        backupFile,
        failedStep: currentStep,
        errorSummary: safeErr,
        rollbackHint,
      })

      errorOutput.write(`\n[发布失败] 步骤 ${currentStep} 出错：${safeErr}\n`)
      if (isPartial) {
        errorOutput.write(
          `[部分失败/实际状态] stateVerified=${stateVerifiedAfterFailure}，后端=${actualBackendSha}，前端=${actualWebSha}${actualWebReleaseId ? ` (${actualWebReleaseId})` : ""}\n`,
        )
      }
      errorOutput.write(`[可操作回退指引] ${rollbackHint}\n`)
      return 1
    } finally {
      if (remoteTmpDir) removeRemoteTempDir(config, remoteTmpDir)
      releaseRemoteLock(config, runId)
      fs.rmSync(tempWorkDir, { recursive: true, force: true })
    }
  }

  // ==================== ROLLBACK ====================
  if (command === "rollback") {
    const runId = createRunId()
    let remote
    try {
      ensureOfficialGitCache({ repoUrl: config.repoUrl, gitCacheDir: config.gitCacheDir })
      remote = inspectRemoteState(config)
    } catch (error) {
      errorOutput.write(`[回退预检失败] ${sanitizeErrorSummary(error.message)}\n`)
      return 1
    }

    let targetWebInput = flags.web || flags.to || ""
    let targetBackendSha = flags.backend || flags.to || ""
    let pairedSourceRunId = null

    // Default rollback: MUST derive paired target from a SINGLE matching trusted REMOTE deploy record!
    if (!targetWebInput && !targetBackendSha) {
      let remoteHistory = []
      try {
        remoteHistory = readRemoteHistory(config)
      } catch (error) {
        errorOutput.write(`[回退中止] 无法读取远端可信部署历史（${sanitizeErrorSummary(error.message)}），请显式指定 --to / --web / --backend。\n`)
        return 1
      }
      const paired = findPairedRollbackTarget(remoteHistory, {
        currentWebSha: remote.webShortSha,
        currentWebReleaseId: remote.webReleaseId,
        currentBackendSha: remote.backendShortSha,
      })
      if (!paired) {
        errorOutput.write(
          "[回退中止] 未在远端部署历史中找到与当前线上状态匹配的成对发布记录，禁止跨次拼凑前后端版本；请显式指定 --to / --web / --backend。\n",
        )
        return 1
      }
      pairedSourceRunId = paired.sourceRunId
      targetWebInput = paired.targetWebReleaseId || paired.targetWebSha || ""
      targetBackendSha = paired.targetBackendSha || ""
    }

    const extractSha = (val) => {
      const m = String(val || "").match(/^([a-f0-9]{7,40})(?:[-.]|$)/i)
      return m ? m[1].slice(0, 7).toLowerCase() : ""
    }
    const targetWebSha = extractSha(targetWebInput)
    const normalizedBackendSha = extractSha(targetBackendSha)

    const rollbackWeb = Boolean(
      targetWebInput &&
        (targetWebSha !== remote.webShortSha || (targetWebInput !== remote.webReleaseId && targetWebInput !== remote.webShortSha)),
    )
    const rollbackBackend = Boolean(normalizedBackendSha && normalizedBackendSha !== remote.backendShortSha)

    if (!rollbackWeb && !rollbackBackend) {
      output.write("当前线上版本已与目标回退版本一致，无需操作。\n")
      return 0
    }

    // Check compatibility for BOTH web and backend (forbid crossing migrations, config, or unknown files!)
    const currentWebFullSha = resolveCommitInCache(config.gitCacheDir, remote.webShortSha)
    const targetWebFullSha = rollbackWeb ? resolveCommitInCache(config.gitCacheDir, targetWebSha) : null
    const currentBackendFullSha = resolveCommitInCache(config.gitCacheDir, remote.backendShortSha)
    const targetBackendFullSha = rollbackBackend ? resolveCommitInCache(config.gitCacheDir, normalizedBackendSha) : null

    const webDiffBetween =
      rollbackWeb && currentWebFullSha && targetWebFullSha
        ? diffFilesInCache(config.gitCacheDir, targetWebFullSha, currentWebFullSha)
        : []
    const backendDiffBetween =
      rollbackBackend && currentBackendFullSha && targetBackendFullSha
        ? diffFilesInCache(config.gitCacheDir, targetBackendFullSha, currentBackendFullSha)
        : []
    const webDiffEntriesBetween =
      rollbackWeb && currentWebFullSha && targetWebFullSha
        ? inspectConfigDiffEntriesSafe(
            config.gitCacheDir,
            targetWebFullSha,
            currentWebFullSha,
            webDiffBetween,
            diffEntriesImpl,
          )
        : []
    const backendDiffEntriesBetween =
      rollbackBackend && currentBackendFullSha && targetBackendFullSha
        ? inspectConfigDiffEntriesSafe(
            config.gitCacheDir,
            targetBackendFullSha,
            currentBackendFullSha,
            backendDiffBetween,
            diffEntriesImpl,
          )
        : []

    const compat = checkRollbackCompatibility({
      currentWebFullSha,
      targetWebFullSha,
      webDiffFilesBetween: webDiffBetween,
      webDiffEntriesBetween,
      currentBackendFullSha,
      targetBackendFullSha,
      backendDiffFilesBetween: backendDiffBetween,
      backendDiffEntriesBetween,
      rollbackWeb,
      rollbackBackend,
    })
    if (!compat.compatible) {
      errorOutput.write(`[禁止不兼容回退] ${compat.reason}\n`)
      return 1
    }

    if (rollbackBackend) {
      if (!remote.dockerImages.includes(`tt-tactics-server:${normalizedBackendSha}`)) {
        errorOutput.write(`[回退中止] 远端缺少目标后端镜像 tt-tactics-server:${normalizedBackendSha}。\n`)
        return 1
      }
      if (!remote.appDirs.includes(normalizedBackendSha)) {
        errorOutput.write(`[回退中止] 远端缺少目标后端编排目录 ${config.remoteRoot}/app/${normalizedBackendSha}。\n`)
        return 1
      }
      if (!remote.appUid || !remote.appGid || remote.appUid <= 0 || remote.appGid <= 0) {
        errorOutput.write(`[回退中止] 无法从当前容器获取有效非 root APP_UID/APP_GID（${remote.appUid}:${remote.appGid}）。\n`)
        return 1
      }
    }

    let targetWebReleaseId = null
    if (rollbackWeb) {
      const matched =
        remote.webReleases.find((r) => r.managed && r.id === targetWebInput) ||
        remote.webReleases.find((r) => r.managed && r.id === targetWebSha) ||
        remote.webReleases.find((r) => r.managed && r.id.startsWith(`${targetWebSha}-`))
      if (!matched) {
        errorOutput.write(
          `[回退中止] 远端 ${config.remoteRoot}/releases/web 中未找到受托管的目标前端版本 ${targetWebInput}。\n`,
        )
        return 1
      }
      targetWebReleaseId = matched.id
      if (!remote.tools.sudoNoPass) {
        errorOutput.write("[回退中止] 远端缺少 sudo -n 权限，无法切换 /srv/tt-tactics/web。\n")
        return 1
      }
    }

    output.write("========================================\n")
    output.write("TT-Tactics 兼容应用层回退计划\n")
    output.write("========================================\n")
    if (pairedSourceRunId) {
      output.write(`成对回退依据（远端历史记录）：${pairedSourceRunId}\n`)
    }
    output.write(
      `前端回退：${rollbackWeb ? `${remote.webShortSha} (${remote.webReleaseId}) -> ${targetWebSha} (${targetWebReleaseId})` : "不变"}\n`,
    )
    output.write(`后端回退：${rollbackBackend ? `${remote.backendShortSha} -> ${normalizedBackendSha}` : "不变"}\n`)
    if (compat.compatibleConfigFiles?.length > 0) {
      output.write(`已知兼容配置示例差异（已校验放行）：${compat.compatibleConfigFiles.join(", ")}\n`)
    }
    output.write("安全边界：仅切换兼容的前后端应用版本，绝不恢复数据库、绝不触碰撤销账本、绝不修改 env/Caddy/systemd。\n")
    output.write("========================================\n")

    const rbPrompter = createPrompter({ input, output })
    let answer = ""
    try {
      answer = await rbPrompter.ask("\n请输入 ROLLBACK 确认执行兼容回退（其他任意输入取消）：")
    } finally {
      rbPrompter.close()
    }
    if (answer !== "ROLLBACK") {
      output.write("已取消回退，未对服务器做任何修改。\n")
      return 1
    }

    try {
      acquireRemoteLock(config, {
        runId,
        action: "rollback",
        targetShortSha: normalizedBackendSha || targetWebSha,
      })
    } catch (error) {
      errorOutput.write(`[加锁失败] ${sanitizeErrorSummary(error.message)}\n`)
      return 1
    }

    let backendSwitchAttempted = false
    let backendRolled = false
    let webSwitchAttempted = false
    let resultingWebSha = remote.webShortSha
    let resultingWebReleaseId = remote.webReleaseId
    let resultingBackendSha = remote.backendShortSha
    let currentStep = "post_lock_snapshot"

    try {
      // Re-read remote state AFTER acquiring lock
      const postLockRemote = inspectRemoteState(config)
      assertSnapshotUnchanged(remote, postLockRemote)

      if (rollbackBackend) {
        currentStep = "rollback_backend"
        backendSwitchAttempted = true
        output.write(`\n[1/回退后端] 正在切回镜像 tt-tactics-server:${normalizedBackendSha}...\n`)
        switchBackendContainer(config, {
          targetShortSha: normalizedBackendSha,
          appUid: remote.appUid,
          appGid: remote.appGid,
        })
        backendRolled = true
        resultingBackendSha = normalizedBackendSha
      }

      if (rollbackWeb) {
        currentStep = "rollback_web"
        webSwitchAttempted = true
        output.write(`\n[2/回退前端] 正在通过 sudo -n 原子切回 ${targetWebReleaseId}...\n`)
        const switchScriptPath = resolveSwitchScriptPath(config, {
          backendSwitched: backendRolled,
          targetShortSha: normalizedBackendSha,
          currentBackendShortSha: remote.backendShortSha,
        })
        rollbackWebRelease(config, { targetReleaseId: targetWebReleaseId, switchScriptPath })
        resultingWebSha = targetWebSha
        resultingWebReleaseId = targetWebReleaseId
      }

      currentStep = "verify_post_rollback"
      output.write("\n[3/回退后核验] 正在核验健康检查、HTTPS 与版本...\n")
      await verifyPostDeploy(config, {
        expectedWebShortSha: resultingWebSha,
        expectedBackendShortSha: resultingBackendSha,
        port: remote.port,
        fetchImpl,
      })

      recordHistory(config, {
        runId,
        action: "rollback",
        status: "success",
        targetShortSha: normalizedBackendSha || targetWebSha,
        previousWebSha: remote.webShortSha,
        previousWebReleaseId: remote.webReleaseId,
        previousBackendSha: remote.backendShortSha,
        resultingWebSha,
        resultingWebReleaseId,
        resultingBackendSha,
        stateVerifiedAfterFailure: true,
        components: [...(rollbackBackend ? ["backend"] : []), ...(rollbackWeb ? ["web"] : [])],
      })

      output.write(`\n[回退成功] 当前线上前端=${resultingWebSha} (${resultingWebReleaseId})，后端=${resultingBackendSha}。\n`)
      return 0
    } catch (error) {
      const anyMutationAttempted = backendSwitchAttempted || webSwitchAttempted
      let stateVerifiedAfterFailure = true
      let actualWebSha = resultingWebSha
      let actualWebReleaseId = resultingWebReleaseId
      let actualBackendSha = resultingBackendSha

      if (anyMutationAttempted) {
        try {
          const observed = inspectRemoteState(config)
          actualWebSha = observed.webShortSha || "unknown"
          actualWebReleaseId = observed.webReleaseId || null
          actualBackendSha = observed.backendShortSha || "unknown"
        } catch {
          stateVerifiedAfterFailure = false
          actualWebSha = "unknown"
          actualWebReleaseId = null
          actualBackendSha = "unknown"
        }
      }

      const isPartial =
        anyMutationAttempted ||
        !stateVerifiedAfterFailure ||
        actualWebSha !== remote.webShortSha ||
        actualBackendSha !== remote.backendShortSha
      const safeErr = sanitizeErrorSummary(error.message)

      recordHistory(config, {
        runId,
        action: "rollback",
        status: isPartial ? "partial_failure" : "failed",
        targetShortSha: normalizedBackendSha || targetWebSha,
        previousWebSha: remote.webShortSha,
        previousWebReleaseId: remote.webReleaseId,
        previousBackendSha: remote.backendShortSha,
        resultingWebSha: actualWebSha,
        resultingWebReleaseId: actualWebReleaseId,
        resultingBackendSha: actualBackendSha,
        stateVerifiedAfterFailure,
        components: [...(rollbackBackend ? ["backend"] : []), ...(rollbackWeb ? ["web"] : [])],
        failedStep: currentStep,
        errorSummary: safeErr,
      })
      errorOutput.write(`\n[回退失败] 步骤 ${currentStep} 出错：${safeErr}\n`)
      if (isPartial) {
        errorOutput.write(
          `[回退部分失败/实际状态] stateVerified=${stateVerifiedAfterFailure}，后端=${actualBackendSha}，前端=${actualWebSha}\n`,
        )
      }
      return 1
    } finally {
      releaseRemoteLock(config, runId)
    }
  }

  errorOutput.write(`未知子命令：${command}\n`)
  printHelp(errorOutput)
  return 2
}
