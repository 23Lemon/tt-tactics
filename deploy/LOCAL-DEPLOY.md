# 本机一键部署工具（`tt-deploy`）安装与使用指南

`tt-deploy` 是用于将官方仓库（`23Lemon/tt-tactics`）最新已通过 `push` CI 的 `main` 提交，安全、可追溯地发布到独立自托管服务器的本机 CLI 工具（附带可双击的 macOS `.command` 入口）。

> **治理与安全红线**
> - GitHub Actions CI（[independent-site-build.yml](../.github/workflows/independent-site-build.yml)）仍严格仅做构建与校验，**绝不自动部署生产**。
> - 本工具**不硬编码**任何本机 SSH 别名、真实域名、IP 或密钥；所有连接信息仅存放在维护者本机受限配置文件中。
> - `status` / `preview` / `history` 对服务器严格**只读**；`deploy` 与 `rollback` 均要求明确人工确认；涉及数据库迁移（`server/drizzle/**`）实际写库时须**单独人工批准**。
> - 本工具**绝不修改**服务器上的 `env/server.env`、`Caddyfile`、`systemd` 或既有定时备份任务；`rollback` 仅回退兼容的前后端应用版本，绝不恢复数据库或触碰独立撤销账本 `revocation-ledger.sqlite`。

---

## 一、前置要求

- **本机（macOS / Linux）**：Node.js `>= 22.13.0`、`git`、`tar`、`ssh`（已在 `~/.ssh/config` 配好目标服务器别名与公钥认证）。
- **目标服务器（通用布局）**：
  - Ubuntu amd64，**本工具使用 sqlite3 直接热备，无需宿主机 Node.js**（若另用 `backup-cron.sh` 定时热备，仍需按[部署规范](../DEPLOYMENT.md)安装 Node.js），已安装 `sqlite3`、`docker`、`docker compose`（项目名 `-p tt-tactics`）、`sha256sum`、`curl`。
  - `deploy` 用户登录，具备 `docker` 权限及切换 `/srv/tt-tactics/web` 所需的 `sudo -n` 权限。
  - 目录布局：
    - `/srv/tt-tactics/app/<7位SHA>/{deploy,server,lib}`
    - `/srv/tt-tactics/web` → 软链至 `/srv/tt-tactics/releases/web/<7位SHA>`（root 管理，经 `switch-web-release.sh` 原子切换）
    - 容器名 `tt-tactics-api`，镜像 `tt-tactics-server:<7位SHA>`，`APP_UID`/`APP_GID` 实时从现有运行容器获取（绝不默认 `1000`）。

---

## 二、本机安装与配置（维护者手动执行）

### 1. 创建本机配置文件

```sh
mkdir -p ~/.config/tt-tactics
cp deploy/local/deploy.env.example ~/.config/tt-tactics/deploy.env
chmod 600 ~/.config/tt-tactics/deploy.env
```

编辑 `~/.config/tt-tactics/deploy.env`，填写本机实际值：

```env
TT_DEPLOY_SSH_HOST=<你在 ~/.ssh/config 中配置的别名>
TT_DEPLOY_ORIGIN=https://<你的正式域名>
```

**查询 GitHub Actions**。双击菜单和命令行共用同一套检查。推荐先用 `gh auth status --hostname github.com` 确认 GitHub CLI 已登录。工具优先使用当前进程显式提供的 `GITHUB_TOKEN` 或 `GH_TOKEN`，未提供时调用 `gh api --hostname github.com`，无需复制令牌到配置文件。没有安装 gh 或 gh 命令执行失败时才尝试匿名查询。已取得的失败、排队或异常数据不会被另一次查询覆盖。

出现 `CI_UNVERIFIED` 表示无法核验，发布保持阻断。匿名限流时可检查 gh 登录状态，或按提示等待额度重置。若使用环境变量认证，检查令牌是否有效且允许读取 Actions。普通 403 不一定是限流。`CI_NOT_GREEN` 表示已查到运行记录，但最新运行尚未成功。

### 2. 从已合并的 main 独立安装或更新

在可信的项目原目录按 [AGENTS.md](../AGENTS.md#每次-pr-合并后同步原目录) 同步并确认工作区干净，确保 `~/.local/bin` 在 `PATH` 中，再执行以下命令。已有配置的机器可跳过第 1 步。

```sh
node deploy/local/install.mjs
tt-deploy help
```

[安装脚本](local/install.mjs)核对本地 `main` 与已获取的 `origin/main` 一致，从该提交导出入口和配套模块到 `~/.local/share/tt-deploy/release-<完整 SHA>-<随机后缀>/`。离线试启动成功后切换 `current` 软链接，保留旧版本。安装不连接服务器，不改配置和部署历史。

- 终端仍用 `tt-deploy`。已有指向本仓库已登记工作树的部署脚本软链接会自动迁移。遇到其他同名文件或未知链接会停止。
- macOS 双击 `~/Applications/TT-Tactics-Deploy.command`。可在 Finder 用 ⇧⌘G 输入 `~/Applications`。若曾给旧菜单创建替身或固定到程序坞，需改用这个新入口。
- 只有工具代码变化时才需重新安装。安装版本决定本机运行的工具代码。实际发布仍从官方仓库获取最新 `main` 并核验该提交的 push CI，保留人工确认和迁移审批。

### 3. 验证安装与旧入口

```sh
command -v tt-deploy
ls -l ~/.local/bin/tt-deploy ~/.local/share/tt-deploy/current
tt-deploy help
```

[合并后收尾](../PR-FINISH.md)在本机已有独立安装且工具文件变化时自动刷新并离线验证。首次安装及旧入口迁移按上节执行。

确认命令指向 `~/.local/share/tt-deploy/current/deploy/scripts/tt-deploy`，且 `current` 指向独立版本目录。需另行核对线上状态时，在项目外运行 `tt-deploy status`，macOS 可用新菜单的选项 1。再检查其他软链接和 Finder 替身。仍有依赖时保留工作树。

## 三、常用命令

| 命令 | 远端写操作 | 说明 |
| --- | --- | --- |
| `tt-deploy status` | 只读 | 查看线上当前前后端 7 位 SHA、容器健康、UID/GID、磁盘、锁状态与官方 `main` CI 状态 |
| `tt-deploy preview` | 只读 | 列出待发布提交与 PR 编号、文件分类结果、预计变更组件，并执行实际只读服务器预检（磁盘/健康/权限/UID/锁）输出全部阻断项 |
| `tt-deploy deploy` | 确认后执行 | 拉取官方 `main` 完整 SHA → 校验 push CI → 隔离构建 → 校验上传 → 先准备/构建后切换 → 热备/切换/核验 |
| `tt-deploy rollback [--to <SHA>] [--web <SHA>] [--backend <SHA>]` | 单独确认后执行 | 仅回退兼容的前后端应用版本；禁止跨迁移/跨配置回退；不动主库/撤销账本/env/Caddy/systemd |
| `tt-deploy history [--limit N]` | 只读 | 查看远端与本地合并后的发布/回退历史（包含跳过与部分失败记录） |

---

## 四、变更分类与安全门禁

1. **官方源码固定与隔离构建**：生产 CLI 严格固定官方仓库 `https://github.com/23Lemon/tt-tactics.git`、工作流 `independent-site-build.yml` 与 `https://api.github.com`（不可被环境变量覆盖；构建子进程剥离 `GITHUB_TOKEN` 等凭据），在独立 bare cache（`~/.cache/tt-tactics/deploy-git`）拉取 `main` 完整 40 位 SHA，通过 `git archive <fullSha>` 隔离构建并校验 `build-meta.json` SHA，绝不携带本地未提交改动。
2. **Push CI 门禁与反重命名差异**：强制校验 `.github/workflows/independent-site-build.yml` 对该完整 SHA 在 `main` 分支上的 `push` 事件最新运行（按运行编号、重试次数排序）为 `completed` + `success`；差异计算使用 `git diff --no-renames` 防止文件移动/重命名漏判。
3. **前后端独立跟踪与精准分类**：
   - `web/src/**`、`web/public/**`、`web/index.html`、`web/build.mjs`、`app/rally/**`、`app/globals.css`、`app/court.jsx`、[前端清单](local/classifier.mjs)中逐项列出的 `app/routine-*` 文件（含 `app/routine-card-state.mjs`）、`app/use-preferences.js`、`package.json`、`package-lock.json` → 仅触发**前端**（不重启后端容器）。
   - `server/src/**`、`server/scripts/**`、`server/package.json`、`server/package-lock.json`、`server/Dockerfile` → 触发**后端**。
   - `lib/auth/username.mjs` 是注册和登录共用的校验模块，变更时同时发布前后端。其他未识别路径仍会阻止发布，数据库迁移仍需单独批准。
   - `lib/table-tennis/*.mjs`（不含测试与审计脚本）→ **共享引擎**，同时触发**前后端**。
   - `server/drizzle/**` → 触发后端，且要求**单独输入 `APPROVE MIGRATION`** 批准实际写库迁移。
   - `*.md`、`docs/**`、测试文件、CI 工作流、Pages/Site 专属文件 → **跳过发布**。
   - `deploy/local/**`、`deploy/scripts/tt-deploy`、`deploy/test/**` → 归类为本机部署工具，**不会误报运行时配置变更**。
   - `deploy/docker-compose.yml`、`deploy/caddy/**`、`deploy/env/**`、`deploy/systemd/**`、`deploy/scripts/backup-cron.sh`、`deploy/scripts/switch-web-release.sh` → 默认**阻断发布与回退**（不泛忽略模板），需人工先核对服务器配置。仅在精确核验路径、普通文件模式（`100644 -> 100644`、`M`）及新旧 Git blob（`3432800` → `94e2973`）完全一致时，放行 `deploy/env/server.env.example` 这次已知兼容差异（PR #78 新增 4 个带服务端默认值的可选注册限流示例项）；取证失败、其他示例改动或任何真实配置变更仍保持阻断。
   - 其他未识别路径 → 按**保守策略阻断发布**。
4. **成对回退与回退后重发**：
   - 默认 `tt-deploy rollback` 仅从**远端可信部署历史**中匹配与当前线上状态一致的同一条成功（或已核实部分失败）记录，提取成对 `previousWebReleaseId` / `previousBackendSha`（例如刚发纯前端时仅回退前端，不会误撤上一次后端）；显式回退同样校验配置/迁移兼容。
   - 重复部署跳过仅比对**当前线上生效**的前后端 SHA；回退后重发同一版本时自动兼容已有受托管目录与 `/srv/tt-tactics/app/<短SHA>`。
5. **加锁快照复核、热备校验与失败实态记录**：
   - `deploy` 与 `rollback` 在获取远端锁后均重读服务器快照并与确认前比对，若确认期间线上已变化则立即中止。
   - 远端临时上传与暂存均落在 `mktemp -d` 创建的 `0700` 私有目录内并在退出时仅清理该目录。
   - 后端升级前强制通过宿主机 `sqlite3` 执行在线 `.backup`（无管道掩盖退出码）+ 完整性/外键/核心表/独立撤销账本未改动核验，生成与 `server/src/backup-runner.mjs` 一致的 `.manifest.json`。
   - 上线后核验拒绝 SPA fallback 伪 200 HTML（校验 `/api/health`、`/build-meta.json`、`web-assets/*` 与 `/sw.js` 的内容类型与正文）。
   - 任一变更尝试后若发生失败（含健康超时或网络中断），自动重读远端真实状态落盘（读不到明确记为 `unknown`），错误信息脱敏；若迁移已尝试执行则绝不提示应用层安全回退，改指 `RELEASE-CHECKLIST.md` 场景 B。
