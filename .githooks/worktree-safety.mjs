import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

export function requireSafe(value, reason) {
  if (!value) throw new Error(reason)
}

export function run(cwd, command, args, allowed = [0]) {
  const result = spawnSync(command, args, {
    cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
  })
  if (result.error) throw result.error
  const action = args[0] === '-c' ? args[args.lastIndexOf('-c') + 2] : args[0]
  requireSafe(allowed.includes(result.status),
    `${command} ${action} 失败 (${result.status}) ${result.stderr.trim()}`)
  return result
}

export const git = (cwd, ...args) => run(cwd, 'git', args).stdout.trimEnd()
export const stat = file => fs.lstatSync(file, { throwIfNoEntry: false })
const nul = raw => raw.split('\0').filter(Boolean)
const inside = (root, file) => file === root || file.startsWith(root + path.sep)

export function trees(root) {
  return git(root, 'worktree', 'list', '--porcelain', '-z').split('\0\0').filter(Boolean).map(record =>
    Object.fromEntries(nul(record).map(line => {
      const i = line.indexOf(' ')
      return i < 0 ? [line, true] : [line.slice(0, i), line.slice(i + 1)]
    })))
}

export function clean(dir) {
  const admin = git(dir, 'rev-parse', '--absolute-git-dir')
  for (const entry of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'BISECT_START', 'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock', 'HEAD.lock', 'locked']) {
    requireSafe(!stat(path.join(admin, entry)), `Git 操作未结束或有锁 ${entry}`)
  }
  const changes = nul(git(dir, '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z',
    '--untracked-files=all', '--ignore-submodules=none'))
  requireSafe(!changes.length, `有 ${changes.length} 项未提交或未跟踪内容，首项 ${JSON.stringify(changes[0])}`)
  const flags = nul(git(dir, 'ls-files', '-v', '-z'))
  requireSafe(flags.every(f => f.startsWith('H ')), '索引含隐藏状态、稀疏检出或未合并文件')
}

// Check known external entry points. Arbitrary shortcuts outside these locations
// and other computers cannot be discovered by a local Git command.
function checkUsage(root, dir) {
  requireSafe(['darwin', 'linux'].includes(process.platform), '当前平台无法自动核验进程和路径依赖')
  // Do not print configuration values, which can include authentication data.
  const config = git(root, 'config', '--null', '--list', '--show-origin')
  requireSafe(!config.includes(dir), 'Git 配置依赖任务目录，需先迁移入口')
  const open = run(root, 'lsof', ['-nP', '-Fn', '+D', dir], [0, 1])
  requireSafe(open.status === 1 && !open.stdout && !open.stderr, '工作树有进程占用或 lsof 无法完整检查')
  for (const base of [root, path.join(root, 'work'), '.local/bin', '.local/share/tt-deploy', 'Applications', 'Desktop']) {
    const folder = path.resolve(os.homedir(), base)
    if (!stat(folder)) continue
    for (const name of fs.readdirSync(folder)) {
      const file = path.join(folder, name)
      if (stat(file)?.isSymbolicLink()) {
        const target = path.resolve(folder, fs.readlinkSync(file))
        requireSafe(!inside(dir, target) && !(fs.existsSync(file) && inside(dir, fs.realpathSync(file))),
          `外部软链接依赖 ${file}`)
      }
    }
    if (process.platform === 'darwin' && ['Desktop', 'Applications'].includes(base)) {
      const aliases = run(folder, 'mdfind', ['-onlyin', folder, 'kMDItemContentType == "com.apple.alias-file"'])
      requireSafe(!aliases.stderr && !aliases.stdout.trim(), `请人工核对 ${base} 的 Finder 替身或索引状态`)
    }
  }
}

// Never let Git remove ignored data. Recognized, entirely untracked entries
// are moved intact on the same filesystem. Everything else blocks removal.
export function inspect(root, dir, archive) {
  clean(dir)
  const tracked = new Set(nul(git(dir, 'ls-files', '-z')))
  const ignored = nul(git(dir, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'))
  const safe = ['node_modules', 'server/node_modules', 'web/dist', 'tsconfig.tsbuildinfo']
  if (archive) safe.push('work', 'outputs')
  const entries = new Set()
  for (const file of ignored) {
    const entry = safe.find(name => inside(name, file)) ??
      (path.basename(file) === '.DS_Store' ? file : null)
    requireSafe(entry, `保留忽略文件 ${JSON.stringify(file)}（共 ${ignored.length} 项）`)
    entries.add(entry)
  }
  for (const entry of entries) {
    requireSafe(![...tracked].some(f => inside(entry, f)), `含版本文件，不能移动 ${entry}`)
    const src = path.join(dir, entry)
    requireSafe(fs.realpathSync(src) === src, `非真实路径 ${entry}`)
  }

  // Independently walk the disk: Git may collapse nested repositories, skip
  // special files, or treat two spellings as the same path. Never follow links.
  const device = fs.statSync(dir).dev
  function walk(folder, saving) {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, item.name)
      const rel = path.relative(dir, file)
      if (rel === '.git' && item.isFile()) continue
      const entry = saving || (entries.has(rel) && file)
      requireSafe(item.name !== '.git', `嵌套仓库 ${rel}`)
      if (entry) {
        requireSafe(!/^(?:\.env.*|\.dev\.vars.*|.*\.(?:pem|key|sqlite3?|db)(?:-.*)?)$/i.test(item.name),
          `疑似凭据或数据库，保留 ${rel}`)
      }
      if (item.isDirectory()) {
        requireSafe(fs.statSync(file).dev === device, `跨卷路径 ${rel}`)
        walk(file, entry)
      } else {
        requireSafe(entry || tracked.has(rel), `发现未纳入清单的文件 ${rel}`)
        const internalLink = entry && item.isSymbolicLink() && !path.isAbsolute(fs.readlinkSync(file))
          && inside(entry, fs.realpathSync(file))
        requireSafe(item.isFile() || internalLink, `外部链接或特殊文件 ${rel}`)
      }
    }
  }
  walk(dir, null)
  checkUsage(root, dir)
  return [...entries]
}

export function preserve(common, number, dir, entries) {
  if (!entries.length) return
  const dest = fs.mkdtempSync(path.join(common, `preserved-pr-${number}-`))
  console.log('保留路径', dest)
  for (const entry of entries) {
    const from = path.join(dir, entry)
    const to = path.join(dest, entry)
    const before = fs.lstatSync(from)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.renameSync(from, to)
    const after = fs.lstatSync(to)
    requireSafe(before.dev === after.dev && before.ino === after.ino, `迁移核验失败 ${entry}`)
  }
}
