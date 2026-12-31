import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { clean, git, inspect, preserve, requireSafe, run, stat, trees } from './worktree-safety.mjs'

const repo = '23Lemon/tt-tactics'
const sha = /^[a-f0-9]{40}$/
const main = 'refs/heads/main'
const upstream = 'refs/remotes/origin/main'

function checkOrigin(root) {
  const official = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)23Lemon\/tt-tactics(?:\.git)?$/
  for (const flags of [[], ['--push']]) {
    requireSafe(official.test(git(root, 'remote', 'get-url', ...flags, '--all', 'origin')),
      'origin 必须只有官方仓库一个地址')
  }
  const mirror = run(root, 'git', ['config', '--bool', '--get', 'remote.origin.mirror'], [0, 1])
  requireSafe(mirror.stdout.trim() !== 'true', '禁止向镜像远端推送')
  requireSafe(git(root, 'config', '--get', 'core.hooksPath') === '.githooks', '请先启用 .githooks')
}

// Use the same GitHub CLI as the PR lookup. A machine's global HTTPS
// helper can refer to an old checkout that has already been removed.
function networkGit(root, ...args) {
  return git(root, '-c', 'credential.https://github.com.helper=',
    '-c', 'credential.https://github.com.helper=!gh auth git-credential', ...args)
}

function mergedPR(root, number) {
  const api = query => JSON.parse(run(root, 'gh', ['api', '--hostname', 'github.com',
    `repos/${repo}/pulls${query}`]).stdout)
  const pr = api('/' + number)
  requireSafe(pr.number === Number(number) && pr.merged === true && pr.merged_at &&
    pr.base?.repo?.full_name === repo && pr.base.ref === 'main' && pr.head?.repo?.full_name === repo,
  '无法确认该 PR 已从本仓库合入 main')
  const { ref: branch, sha: head } = pr.head
  const merge = pr.merge_commit_sha
  requireSafe(/^(codex|antigravity|gemini)\/[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(branch)
    && sha.test(head) && sha.test(merge), '非已知平台任务分支或 SHA 无效')
  git(root, 'check-ref-format', 'refs/heads/' + branch)
  return { branch, head, merge, ref: 'refs/heads/' + branch, api }
}

function exclusive(pr) {
  for (const filter of ['head=23Lemon:', 'base=']) {
    const list = pr.api('?state=open&' + filter + encodeURIComponent(pr.branch))
    requireSafe(Array.isArray(list) && list.length === 0, '分支可能仍被其他 PR 使用')
  }
}

function remote(root, ref) {
  const lines = networkGit(root, 'ls-remote', '--heads', 'origin', main, ref).split('\n')
  const refs = new Map()
  for (const line of lines) {
    const [id, name] = line.split('\t')
    requireSafe(sha.test(id) && [main, ref].includes(name) && !refs.has(name), '远端引用异常')
    refs.set(name, id)
  }
  requireSafe(refs.has(main), '无法确认远端 main')
  return refs
}

function ancestor(root, a, b) {
  return run(root, 'git', ['merge-base', '--is-ancestor', a, b], [0, 1]).status === 0
}

function checkMain(root, tip, synced) {
  const [first, ...others] = trees(root)
  requireSafe(first.worktree === root && first.branch === main && !first.locked &&
    !others.some(t => t.branch === main), '原目录须独占 main')
  clean(root)
  requireSafe(git(root, 'rev-parse', upstream) === tip && (synced ? first.HEAD === tip :
    ancestor(root, first.HEAD, tip)), 'main 不可快进或引用已改变')
  return first.HEAD
}

function sync(root, pr, apply) {
  if (process.env.TT_FINISH_MERGE) {
    requireSafe(process.env.TT_FINISH_MERGE === pr.merge && git(root, 'rev-parse', 'HEAD') === pr.merge &&
      git(root, 'symbolic-ref', 'HEAD') === main, '钩子与本次合并不匹配')
  } else if (apply) networkGit(root, 'fetch', '--no-prune', '--no-tags', 'origin', 'main')
  const tip = remote(root, pr.ref).get(main)
  requireSafe(git(root, 'rev-parse', upstream) === tip, '本地引用已过期，请先 git fetch origin main 后重试')
  requireSafe(ancestor(root, pr.merge, tip), '合并提交不在 origin/main 历史中')
  const first = trees(root)[0]
  if (first.branch === pr.ref) {
    requireSafe(first.HEAD === pr.head && !trees(root).slice(1).some(t => t.branch === main),
      '原目录有额外提交或 main 被占用')
    clean(root)
    exclusive(pr)
    console.log('原目录需切回 main')
    requireSafe(ancestor(root, main, tip), '本地 main 无法快进')
    requireSafe(first.HEAD === git(root, 'rev-parse', 'HEAD'), '原目录 HEAD 已改变')
    if (!apply) {
      console.log('main 将同步至', tip.slice(0, 8))
      return tip
    }
    git(root, 'switch', '--no-overwrite-ignore', 'main')
  }
  const from = checkMain(root, tip, false)
  console.log('main', from.slice(0, 8), from === tip ? '已同步' : '快进至 ' + tip.slice(0, 8))
  if (apply && from !== tip) git(root, 'merge', '--ff-only', '--no-overwrite-ignore', tip)
  if (apply) {
    checkMain(root, tip, true)
    console.log('原目录已核验', git(root, 'status', '-sb'), tip.slice(0, 8))
  }
  return tip
}

function refreshTool(root, tip, apply) {
  const current = path.join(os.homedir(), '.local/share/tt-deploy/current')
  if (!stat(current)) return console.log('tt-deploy 未独立安装，跳过更新')
  const installed = /^release-([a-f0-9]{40})-[a-zA-Z0-9]+$/.exec(fs.readlinkSync(current))
  requireSafe(installed, '无法识别本机部署工具的安装版本')
  if (!git(root, 'diff', '--name-only', '--no-renames', installed[1], tip, '--',
    'deploy/local', 'deploy/scripts/tt-deploy')) return console.log('tt-deploy 无需更新')
  console.log('需更新已独立安装的 tt-deploy 并离线验证 help')
  if (apply) {
    run(root, process.execPath, ['deploy/local/install.mjs'])
    run(root, path.join(os.homedir(), '.local/bin/tt-deploy'), ['help'])
    requireSafe(fs.readlinkSync(current).startsWith('release-' + tip + '-'), '工具版本未对齐')
    console.log('tt-deploy 已更新，help 验证通过')
  }
}

function localHead(root, ref) {
  const lines = git(root, 'for-each-ref', '--format=%(refname) %(objectname) %(symref)', ref)
  const line = lines.split('\n').find(value => value.startsWith(ref + ' '))
  if (!line) return
  const [, id, target] = line.split(' ')
  requireSafe(!target && sha.test(id), '任务分支指向符号引用或无法读取')
  return id
}

function task(root, pr, archive) {
  const local = localHead(root, pr.ref)
  requireSafe(!local || local === pr.head, '本地分支已有其他提交')
  const [, ...others] = trees(root)
  const matches = others.filter(t => t.branch === pr.ref)
  const expected = [path.join(root, 'work', pr.branch), path.join(root, pr.branch)]
  requireSafe(matches.length <= 1 && !others.some(t => expected.includes(t.worktree) && t.branch !== pr.ref),
    '工作树与分支对应不唯一或路径被其他任务使用')
  const t = matches[0]
  for (const dir of expected) {
    requireSafe(dir === t?.worktree || !stat(dir), '预期路径存在未匹配的目录')
  }
  if (!t) return { local }
  const dir = t.worktree
  requireSafe(local && t.HEAD === pr.head && !t.locked && !t.prunable && expected.includes(dir) &&
    fs.realpathSync(dir) === dir && git(dir, 'rev-parse', '--show-toplevel') === dir &&
    git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir') === path.join(root, '.git') &&
    git(dir, 'symbolic-ref', 'HEAD') === pr.ref && !others.some(o => o.worktree.startsWith(dir + path.sep)),
  '工作树锁定、嵌套或路径、HEAD 不匹配')
  return { local, dir, entries: inspect(root, dir, archive) }
}

function finish(root, number, { apply, keep, archive }) {
  checkOrigin(root)
  const pr = mergedPR(root, number)
  console.log(apply ? '执行' : 'dry-run', '#' + number, pr.branch, pr.head, '→', pr.merge)
  const tip = sync(root, pr, apply)
  refreshTool(root, tip, apply)
  if (keep) return console.log('按要求保留任务工作树和分支')
  const parents = git(root, 'show', '-s', '--format=%P', pr.merge).split(' ')
  if (parents.length > 1) {
    requireSafe(parents.length === 2 && parents[1] === pr.head, '合并提交的源父提交不匹配')
  }
  const merged = ancestor(root, pr.head, pr.merge)
  requireSafe(merged || git(root, 'rev-parse', pr.head + '^{tree}') === git(root, 'rev-parse', pr.merge + '^{tree}'),
    '压缩或变基后无法证明完整纳入')
  const checkRemote = () => {
    checkOrigin(root)
    const refs = remote(root, pr.ref)
    requireSafe(refs.get(main) === tip && (!refs.has(pr.ref) || refs.get(pr.ref) === pr.head),
      '远端 main 或源分支已变化')
    return refs.has(pr.ref)
  }
  exclusive(pr)
  const pushed = checkRemote()
  // A branch can be checked out independently of the worktree that ran the command.
  const plan = task(root, pr, archive)
  console.log('工作树', plan.dir ?? '已不存在', '远端分支', pushed ? '待删' : '已不存在',
    '本地分支', plan.local ? '待删' : '已不存在')
  if (plan.entries?.length) console.log('先原样保留到主仓库 .git/preserved-pr-*', JSON.stringify(plan.entries))
  if (!apply) return

  // Re-read after network calls. Never continue on a partial failure.
  if (plan.dir) {
    checkMain(root, tip, true)
    const again = task(root, pr, archive)
    requireSafe(JSON.stringify(again) === JSON.stringify(plan), '工作树状态已变')
    preserve(path.join(root, '.git'), number, plan.dir, plan.entries)
    const ready = task(root, pr, false)
    requireSafe(ready.dir === plan.dir && !ready.entries.length, '移除前发现新文件或工作树变化')
    git(root, 'worktree', 'remove', plan.dir)
    console.log('已移除任务工作树')
  }
  if (pushed) {
    exclusive(pr)
    checkMain(root, tip, true)
    requireSafe(checkRemote() && !task(root, pr, false).dir, '远端或工作树状态已变')
    networkGit(root, 'push', '--no-follow-tags', '--force-with-lease=' + pr.ref + ':' + pr.head, 'origin', ':' + pr.ref)
    console.log('已移除远端分支')
  }
  requireSafe(!checkRemote(), '远端分支仍存在')
  if (plan.local) {
    exclusive(pr)
    checkMain(root, tip, true)
    const last = task(root, pr, false)
    requireSafe(!last.dir && last.local === pr.head, '本地分支状态已变')
    const included = merged || ancestor(root, pr.head, tip)
    git(root, 'branch', included ? '-d' : '-D', '--', pr.branch)
    console.log('已移除本地分支')
  }
  checkMain(root, tip, true)
  const end = task(root, pr, false)
  requireSafe(!end.local && !end.dir && !checkRemote(), '收尾验收失败')
  console.log('验收通过', git(root, 'status', '-sb'), tip.slice(0, 8))
}

function mainProgram() {
  const [number, ...flags] = process.argv.slice(2)
  requireSafe(/^[1-9]\d*$/.test(number) && flags.every(f =>
    ['--apply', '--dry-run', '--keep', '--archive'].includes(f)) &&
    !(flags.includes('--apply') && flags.includes('--dry-run')) &&
    !(flags.includes('--keep') && flags.includes('--archive')),
  '用法 node .githooks/finish-pr.mjs PR号 [--dry-run | --apply] [--keep | --archive]')
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_NAMESPACE']) {
    requireSafe(!process.env[key], '请在普通终端运行，移除 ' + key)
  }
  const root = trees(process.cwd())[0].worktree
  requireSafe(fs.realpathSync(root) === root && stat(path.join(root, '.git'))?.isDirectory(),
    '无法确认原目录')
  const options = { apply: flags.includes('--apply'), keep: flags.includes('--keep'), archive: flags.includes('--archive') }
  if (!options.apply) return finish(root, number, options)
  process.env.TT_FINISH_RUNNING = '1'
  const lock = path.join(root, '.git', 'finish-pr.lock')
  fs.mkdirSync(lock)
  try { finish(root, number, options) } finally { fs.rmdirSync(lock) }
}

try { mainProgram() } catch (error) {
  console.error('收尾停止，保留未处理项目。', error.message)
  process.exitCode = 1
}
