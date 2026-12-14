#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const LOCAL_EMAIL_SUFFIXES = [
  '.local',
  '.localdomain',
  '.lan',
  '.home',
  '.internal',
  '.localhost',
]
const NOREPLY_EMAIL_RE = /^(\d+\+)?[a-z0-9-]+@users\.noreply\.github\.com$/i

function allow() {
  process.stdout.write('{"decision":"allow"}\n')
  process.exit(0)
}

function deny(reason) {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason }) + '\n')
  process.exit(0)
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function getOsRealName() {
  if (process.platform !== 'darwin') return ''
  try {
    return execFileSync('id', ['-F'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

function getHostVariants() {
  const host = (os.hostname() || '').trim().toLowerCase()
  const shortHost = host.replace(/\.local$/i, '')
  return [...new Set([host, shortHost].filter((v) => v && v.length >= 3))]
}

function runGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

function parseIdent(ident) {
  const match = /^(.+?)\s+<([^>]+)>/.exec(ident || '')
  if (!match) return null
  return { name: match[1].trim(), email: match[2].trim() }
}

function checkEmail(email, hostVariants, requireNoreply, expectedEmail) {
  if (!email || !email.includes('@') || /\s/.test(email)) {
    return `无效或空邮箱 (${email || ''})`
  }
  const lower = email.toLowerCase()
  const domain = lower.slice(lower.lastIndexOf('@') + 1)
  if (
    LOCAL_EMAIL_SUFFIXES.some((suffix) => domain.endsWith(suffix)) ||
    domain === 'localhost'
  ) {
    return `检测到本机/内网域名邮箱 (${email})`
  }
  for (const h of hostVariants) {
    if (domain === h || domain.startsWith(`${h}.`)) {
      return `检测到本机主机名邮箱 (${email})`
    }
  }
  if (requireNoreply && !NOREPLY_EMAIL_RE.test(email)) {
    return `公开 GitHub 仓库要求使用 @users.noreply.github.com 邮箱，当前为 ${email}`
  }
  if (expectedEmail && lower !== expectedEmail.toLowerCase()) {
    return `邮箱 (${email}) 与仓库约定 (${expectedEmail}) 不一致`
  }
  return ''
}

function checkName(name, osRealName, expectedName) {
  if (!name) return '提交者名称为空'
  if (expectedName && name !== expectedName) {
    return `提交者名称 (${name}) 与仓库约定 (${expectedName}) 不一致`
  }
  if (osRealName && name === osRealName && name !== expectedName) {
    return '检测到当前系统账户实名，禁止用于 Git 提交'
  }
  return ''
}

function extractTargetCwd(cmd, fallbackCwd) {
  const m = /\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd)
  const rawPath = m && (m[1] || m[2] || m[3])
  if (!rawPath) return fallbackCwd
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(fallbackCwd, rawPath)
}

function extractInlineOverrides(cmd) {
  const names = []
  const emails = []
  for (const re of [
    /(?:^|\s)(?:GIT_AUTHOR_NAME|GIT_COMMITTER_NAME)=(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g,
    /-c\s+user\.name=(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g,
  ]) {
    for (const m of cmd.matchAll(re)) names.push((m[1] || m[2] || m[3] || '').trim())
  }
  for (const re of [
    /(?:^|\s)(?:GIT_AUTHOR_EMAIL|GIT_COMMITTER_EMAIL)=(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g,
    /-c\s+user\.email=(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g,
  ]) {
    for (const m of cmd.matchAll(re)) emails.push((m[1] || m[2] || m[3] || '').trim())
  }
  for (const m of cmd.matchAll(/--author(?:=|\s+)(?:"([^"<]+)<([^>]+)>"|'([^'<]+)<([^>]+)>'|([^<\s]+)<([^>]+)>)/g)) {
    names.push((m[1] || m[3] || m[5] || '').trim())
    emails.push((m[2] || m[4] || m[6] || '').trim())
  }
  return { names, emails }
}

function main() {
  const raw = readStdin()
  if (!raw.trim()) allow()

  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    allow()
  }

  if (payload?.toolCall?.name !== 'run_command') allow()
  const cmd = String(payload?.toolCall?.args?.CommandLine || '')
  if (!cmd) allow()

  const isGitWrite =
    /(?:^|[;&|]\s*|\s)git(?:\s+(?:-[A-Za-z]|--[\w-]+)(?:\s+\S+)?)*\s+(commit|push|merge|rebase|cherry-pick|am|revert|tag)\b/.test(
      cmd,
    )
  const isGhPrWrite = /\bgh\s+pr\s+(create|edit|comment|merge)\b/.test(cmd)
  if (!isGitWrite && !isGhPrWrite) allow()

  const osRealName = getOsRealName()
  const hostVariants = getHostVariants()
  const baseCwd = String(payload?.cwd || process.cwd())
  const repoCwd = extractTargetCwd(cmd, baseCwd)

  if (/\bgit\b[^;&|]*\b(commit|push)\b[^;&|]*(?:--no-verify(?:\s|$)|\s-n(?:\s|$))/.test(cmd)) {
    deny('Git 隐私保护拦截：禁止对 git commit / git push 使用 --no-verify (-n) 绕过身份校验钩子。')
  }
  if (/\bcore\.hooksPath\s*=/i.test(cmd)) {
    deny('Git 隐私保护拦截：禁止在提交/推送命令中临时覆盖 core.hooksPath。')
  }

  const insideRepo = runGit(repoCwd, ['rev-parse', '--is-inside-work-tree']) === 'true'
  const expectedName = insideRepo ? runGit(repoCwd, ['config', '--get', 'hooks.expectedName']) : ''
  const expectedEmail = insideRepo ? runGit(repoCwd, ['config', '--get', 'hooks.expectedEmail']) : ''

  if (osRealName && osRealName !== expectedName && cmd.includes(osRealName)) {
    deny('Git 隐私保护拦截：命令文本中包含当前系统账户实名，请先移除后再执行。')
  }
  for (const h of hostVariants) {
    const escaped = h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`@${escaped}(?:\\.local)?\\b`, 'i').test(cmd)) {
      deny('Git 隐私保护拦截：命令文本中包含本机主机名邮箱，请改用 GitHub noreply 邮箱。')
    }
  }
  if (/\b[^\s<>()]+@[^\s<>()]+\.(?:local|localdomain|lan|home|internal|localhost)\b/i.test(cmd)) {
    deny('Git 隐私保护拦截：命令文本中包含本机/内网域名邮箱，已阻止执行。')
  }

  if (!isGitWrite || !insideRepo) allow()

  const originUrl = runGit(repoCwd, ['remote', 'get-url', 'origin'])
  const isGithubRepo = /github\.com[:/]/i.test(originUrl)
  const requireNoreplyCfg = runGit(repoCwd, ['config', '--get', 'hooks.requireNoreply']).toLowerCase()
  const requireNoreply = requireNoreplyCfg === 'false' ? false : isGithubRepo

  const overrides = extractInlineOverrides(cmd)
  for (const name of overrides.names) {
    const err = checkName(name, osRealName, expectedName)
    if (err) deny(`Git 隐私保护拦截（命令行参数）：${err}`)
  }
  for (const email of overrides.emails) {
    const err = checkEmail(email, hostVariants, requireNoreply, expectedEmail)
    if (err) deny(`Git 隐私保护拦截（命令行参数）：${err}`)
  }

  for (const [role, varName] of [
    ['Author', 'GIT_AUTHOR_IDENT'],
    ['Committer', 'GIT_COMMITTER_IDENT'],
  ]) {
    const ident = parseIdent(runGit(repoCwd, ['var', varName]))
    if (!ident) {
      deny(`Git 隐私保护拦截：无法解析当前仓库的 ${role} 身份，请先配置 user.name 与 user.email。`)
    }
    const nameErr = checkName(ident.name, osRealName, expectedName)
    if (nameErr) deny(`Git 隐私保护拦截（${role}）：${nameErr}`)
    const emailErr = checkEmail(ident.email, hostVariants, requireNoreply, expectedEmail)
    if (emailErr) deny(`Git 隐私保护拦截（${role}）：${emailErr}`)
  }

  allow()
}

main()
