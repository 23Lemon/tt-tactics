import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const OFFICIAL_REPO_URL = "https://github.com/23Lemon/tt-tactics.git"
export const OFFICIAL_GITHUB_REPO = "23Lemon/tt-tactics"
export const OFFICIAL_WORKFLOW_FILE = "independent-site-build.yml"
export const OFFICIAL_CI_API_BASE_URL = "https://api.github.com"
export const DEFAULT_REMOTE_ROOT = "/srv/tt-tactics"
export const DEFAULT_COMPOSE_PROJECT = "tt-tactics"
export const DEFAULT_CONTAINER_NAME = "tt-tactics-api"
export const DEFAULT_MIN_DISK_FREE_MB = 1024
export const DEFAULT_MIN_WEB_DISK_FREE_MB = 256
export const DEFAULT_HEALTH_TIMEOUT_SEC = 60

export function defaultConfigDir() {
  const xdg = String(process.env.XDG_CONFIG_HOME || "").trim()
  if (xdg) return path.join(xdg, "tt-tactics")
  return path.join(os.homedir(), ".config", "tt-tactics")
}

export function defaultConfigPath() {
  return path.join(defaultConfigDir(), "deploy.env")
}

export function defaultLocalHistoryPath() {
  return path.join(defaultConfigDir(), "deploy-history.jsonl")
}

export function defaultGitCacheDir() {
  const xdgCache = String(process.env.XDG_CACHE_HOME || "").trim()
  if (xdgCache) return path.join(xdgCache, "tt-tactics", "deploy-git")
  return path.join(os.homedir(), ".cache", "tt-tactics", "deploy-git")
}

export function shellQuote(value) {
  const str = String(value ?? "")
  return `'${str.replace(/'/g, `'\\''`)}'`
}

export function parseEnvFile(content) {
  const result = {}
  const lines = String(content || "").split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const eqIndex = line.indexOf("=")
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim()
    if (!/^[A-Z0-9_]+$/i.test(key)) continue
    let val = line.slice(eqIndex + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    }
    result[key] = val
  }
  return result
}

function readConfigFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {}
  const raw = fs.readFileSync(filePath, "utf8")
  if (filePath.endsWith(".json")) {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`配置文件格式无效（需为 JSON 对象）：${filePath}`)
    }
    return {
      TT_DEPLOY_SSH_HOST: parsed.sshHost ?? parsed.TT_DEPLOY_SSH_HOST,
      TT_DEPLOY_ORIGIN: parsed.origin ?? parsed.TT_DEPLOY_ORIGIN,
      TT_DEPLOY_REMOTE_ROOT: parsed.remoteRoot ?? parsed.TT_DEPLOY_REMOTE_ROOT,
      TT_DEPLOY_COMPOSE_PROJECT: parsed.composeProject ?? parsed.TT_DEPLOY_COMPOSE_PROJECT,
      TT_DEPLOY_CONTAINER_NAME: parsed.containerName ?? parsed.TT_DEPLOY_CONTAINER_NAME,
      TT_DEPLOY_MIN_DISK_FREE_MB: parsed.minDiskFreeMb ?? parsed.TT_DEPLOY_MIN_DISK_FREE_MB,
      TT_DEPLOY_HEALTH_TIMEOUT_SEC: parsed.healthTimeoutSec ?? parsed.TT_DEPLOY_HEALTH_TIMEOUT_SEC,
      TT_DEPLOY_HISTORY_FILE: parsed.historyFile ?? parsed.TT_DEPLOY_HISTORY_FILE,
      TT_DEPLOY_GIT_CACHE_DIR: parsed.gitCacheDir ?? parsed.TT_DEPLOY_GIT_CACHE_DIR,
    }
  }
  return parseEnvFile(raw)
}

export function validateSshHost(sshHost) {
  const host = String(sshHost || "").trim()
  if (!host) {
    throw new Error("缺少本机 SSH 别名配置（TT_DEPLOY_SSH_HOST）。请在本机配置文件中设置，禁止硬编码。")
  }
  if (host.startsWith("-") || !/^[A-Za-z0-9._@:-]+$/.test(host)) {
    throw new Error(`无效的 SSH 别名：${host}`)
  }
  return host
}

export function validateOrigin(origin, { allowHttpForTest = false } = {}) {
  const raw = String(origin || "").trim()
  if (!raw) {
    throw new Error("缺少线上 HTTPS Origin 配置（TT_DEPLOY_ORIGIN）。请在本机配置文件中设置，例如 https://your-domain.example。")
  }
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`无效的 Origin URL：${raw}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error("Origin URL 不得包含用户名或密码凭据。")
  }
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error(`Origin URL 不得包含路径、查询参数或片段：${raw}`)
  }
  if (parsed.protocol !== "https:" && !(allowHttpForTest && parsed.protocol === "http:")) {
    throw new Error(`Origin 必须使用 https:// 协议：${raw}`)
  }
  return `${parsed.protocol}//${parsed.host}`
}

export function validateRemoteRoot(remoteRoot) {
  const root = String(remoteRoot || DEFAULT_REMOTE_ROOT).trim().replace(/\/+$/, "")
  if (!root || !root.startsWith("/") || root === "/" || root.includes("..")) {
    throw new Error(`无效的远端根目录：${remoteRoot}`)
  }
  if (!/^\/[A-Za-z0-9._/ -]+$/.test(root)) {
    throw new Error(`远端根目录包含不支持的字符：${remoteRoot}`)
  }
  return root
}

export function validatePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`${name} 必须是正整数，当前值：${raw}`)
  }
  return num
}

export function loadDeployConfig({ cliFlags = {}, env = process.env, testOverrides = null } = {}) {
  const explicitConfigPath = cliFlags.config || env.TT_DEPLOY_CONFIG || ""
  let configPath = explicitConfigPath
  if (!configPath) {
    const envDefault = defaultConfigPath()
    const jsonDefault = path.join(defaultConfigDir(), "deploy.json")
    configPath = fs.existsSync(envDefault) ? envDefault : fs.existsSync(jsonDefault) ? jsonDefault : envDefault
  }

  if (explicitConfigPath && !fs.existsSync(explicitConfigPath)) {
    throw new Error(`指定的配置文件不存在：${explicitConfigPath}`)
  }

  const fromFile = readConfigFile(configPath)
  const pick = (flagKey, envKey, fallback = "") => {
    if (cliFlags[flagKey] !== undefined && String(cliFlags[flagKey]).trim() !== "") {
      return String(cliFlags[flagKey]).trim()
    }
    if (env[envKey] !== undefined && String(env[envKey]).trim() !== "") {
      return String(env[envKey]).trim()
    }
    if (fromFile[envKey] !== undefined && String(fromFile[envKey]).trim() !== "") {
      return String(fromFile[envKey]).trim()
    }
    return fallback
  }

  // Production CLI strictly pins official repo, workflow, GitHub API, ssh binary, and web build command.
  // Only programmatic testOverrides (injected by isolated unit/integration tests) may override these.
  const allowHttpForTest = Boolean(testOverrides?.allowHttpOrigin)
  const sshHost = validateSshHost(pick("sshHost", "TT_DEPLOY_SSH_HOST", ""))
  const origin = validateOrigin(pick("origin", "TT_DEPLOY_ORIGIN", ""), { allowHttpForTest })
  const remoteRoot = validateRemoteRoot(pick("remoteRoot", "TT_DEPLOY_REMOTE_ROOT", DEFAULT_REMOTE_ROOT))
  const composeProject = pick("composeProject", "TT_DEPLOY_COMPOSE_PROJECT", DEFAULT_COMPOSE_PROJECT)
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(composeProject)) {
    throw new Error(`无效的 Compose 项目名：${composeProject}`)
  }
  const containerName = pick("containerName", "TT_DEPLOY_CONTAINER_NAME", DEFAULT_CONTAINER_NAME)
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(containerName)) {
    throw new Error(`无效的容器名：${containerName}`)
  }

  const ciApiBaseUrl = testOverrides?.ciApiBaseUrl || OFFICIAL_CI_API_BASE_URL
  const isOfficialCiApi = String(ciApiBaseUrl).replace(/\/+$/, "") === OFFICIAL_CI_API_BASE_URL

  return {
    configPath,
    sshHost,
    origin,
    repoUrl: testOverrides?.repoUrl || OFFICIAL_REPO_URL,
    githubRepo: testOverrides?.githubRepo || OFFICIAL_GITHUB_REPO,
    workflowFile: testOverrides?.workflowFile || OFFICIAL_WORKFLOW_FILE,
    remoteRoot,
    composeProject,
    containerName,
    minDiskFreeMb: validatePositiveInt(
      pick("minDiskFreeMb", "TT_DEPLOY_MIN_DISK_FREE_MB", ""),
      DEFAULT_MIN_DISK_FREE_MB,
      "TT_DEPLOY_MIN_DISK_FREE_MB",
    ),
    minWebDiskFreeMb: validatePositiveInt(
      pick("minWebDiskFreeMb", "TT_DEPLOY_MIN_WEB_DISK_FREE_MB", ""),
      DEFAULT_MIN_WEB_DISK_FREE_MB,
      "TT_DEPLOY_MIN_WEB_DISK_FREE_MB",
    ),
    healthTimeoutSec: validatePositiveInt(
      pick("healthTimeoutSec", "TT_DEPLOY_HEALTH_TIMEOUT_SEC", ""),
      DEFAULT_HEALTH_TIMEOUT_SEC,
      "TT_DEPLOY_HEALTH_TIMEOUT_SEC",
    ),
    localHistoryPath: pick("historyFile", "TT_DEPLOY_HISTORY_FILE", defaultLocalHistoryPath()),
    gitCacheDir: pick("gitCacheDir", "TT_DEPLOY_GIT_CACHE_DIR", defaultGitCacheDir()),
    sshBin: testOverrides?.sshBin || "ssh",
    ciApiBaseUrl,
    // Never pass real GitHub token to non-official CI endpoints
    githubToken: isOfficialCiApi ? env.GITHUB_TOKEN || env.GH_TOKEN || "" : "",
    webBuildCmd: testOverrides?.webBuildCmd || "",
  }
}
