// Install the merged deployment tool only. No SSH, config writes or production actions.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim()
const sha = git("rev-parse", "--verify", "refs/heads/main^{commit}")
if (sha !== git("rev-parse", "--verify", "refs/remotes/origin/main^{commit}")) {
  throw new Error("请先获取并同步本地 main，再安装。")
}
const home = os.homedir()
const base = path.join(home, ".local/share/tt-deploy")
const current = path.join(base, "current")
const cli = path.join(home, ".local/bin/tt-deploy")
const menu = path.join(home, "Applications/TT-Tactics-Deploy.command")
const launcher = `#!/bin/bash
set -eu
cd -P "$HOME/.local/share/tt-deploy/current/deploy/local"
exec "$PWD/TT-Tactics-Deploy.command"
`
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false })
const targetCli = path.join(current, "deploy/scripts/tt-deploy")
const allowed = new Set([targetCli])
for (const entry of git("worktree", "list", "--porcelain", "-z").split("\0")) {
  if (entry.startsWith("worktree ")) allowed.add(path.join(entry.slice(9), "deploy/scripts/tt-deploy"))
}
for (const file of [cli, current]) {
  const info = stat(file)
  if (info && !(info.isSymbolicLink() && (file === cli
    ? allowed.has(fs.readlinkSync(file))
    : /^release-[a-f0-9]{40}-[a-zA-Z0-9]+$/.test(fs.readlinkSync(file))))) {
    throw new Error(`保留已有入口，请先核对 ${file}`)
  }
}
const mac = process.platform === "darwin"
if (mac && stat(menu) && (!stat(menu).isFile() || fs.readFileSync(menu, "utf8") !== launcher)) {
  throw new Error(`保留已有菜单，请先核对 ${menu}`)
}
fs.mkdirSync(base, { recursive: true, mode: 0o700 })
fs.mkdirSync(path.dirname(cli), { recursive: true })
const release = fs.mkdtempSync(path.join(base, `release-${sha}-`))
const archive = execFileSync("git", ["archive", sha, "deploy/scripts/tt-deploy", "deploy/local"])
execFileSync("tar", ["-xf", "-", "-C", release], { input: archive })
const tool = path.join(release, "deploy/scripts/tt-deploy")
const command = path.join(release, "deploy/local/TT-Tactics-Deploy.command")
fs.accessSync(tool, fs.constants.X_OK)
execFileSync(process.execPath, [tool, "help"])
if (mac) {
  fs.accessSync(command, fs.constants.X_OK)
  execFileSync("/bin/bash", [command], { input: "0\n" })
  fs.mkdirSync(path.dirname(menu), { recursive: true })
  if (!stat(menu)) fs.writeFileSync(menu, launcher, { flag: "wx", mode: 0o755 })
}
function link(target, file) {
  const temp = file + ".new-" + process.pid
  fs.symlinkSync(target, temp)
  fs.renameSync(temp, file)
}
link(path.basename(release), current)
link(targetCli, cli)
console.log(`tt-deploy installed: ${sha}\n${cli}`)
if (mac) console.log(menu)
