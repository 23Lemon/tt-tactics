# 独立后端部署架构与运维规范

本文档定义乒乓球发接发技战术分析平台独立后端的部署架构、目录规范、安全要求、第 10 批运行契约与维护流程，供后续开发与 AI 工具协作遵循。长期产品与技术方案见 [BACKEND-PLAN.md](BACKEND-PLAN.md)，分批串行开发与验收标准见 [BACKEND-ROADMAP.md](BACKEND-ROADMAP.md)，人工上线/回滚清单见 [deploy/RELEASE-CHECKLIST.md](deploy/RELEASE-CHECKLIST.md)，封闭容器实机复现指南见 [deploy/CLOSED-VERIFICATION.md](deploy/CLOSED-VERIFICATION.md)，本机一键部署工具见 [deploy/LOCAL-DEPLOY.md](deploy/LOCAL-DEPLOY.md)。

> **文档分层与安全红线**：本公开文档仅记录架构约定与操作规范，**严禁**写入服务器 IP、实例 ID、实际 SSH 用户名、私钥路径、密码、Token、运行时 `.env` 密钥或具体生产安全阈值等生产环境细节。实际连接信息由维护者通过本机 `~/.ssh/config` 与本机私有交接文档独立管理；生产环境变量仅存放于服务器本地受限目录，不进入 Git 仓库或容器镜像。

---

## 1. 技术架构

- **独立定位与隔离**：独立自托管后端用于提供账号体系、云端存储与跨设备同步，与现有 **GitHub Pages** 和 **ChatGPT Site** 保持完全隔离，不破坏既有入口。
- **单机轻量架构**：采用单台轻量云服务器，保持环境精简，不安装无关管理面板或冗余后台服务。
- **同域名前后端与反向代理**：使用 **Caddy** 统一处理公网入口与自动 HTTPS，规划为同域名前后端架构——前端页面挂载于根路径，`/api/*` 反向代理至本机回环后端容器（传递 `X-Real-IP {remote_host}` 并剥离客户端伪造的 `X-Forwarded-Host`），减少不必要的跨域（CORS）配置。
- **应用与数据层**：后端采用 **Node.js（ESM / Hono）+ SQLite（`better-sqlite3` WAL 模式）+ Drizzle ORM + Better Auth + Resend 免费套餐适配**，以 **Docker / Docker Compose** 仅回环容器化运行（第 1–8 批已全部合并，其中第 8 批 #47；第 9 批完成运行模式门禁、安全硬化、Resend 免费套餐适配、版本化构建、静态原子切换与封闭容器联测工具，待评审合并）。

---

## 2. 目录、权限与第 10 批运行契约

服务器上的项目部署、运行配置与持久化数据统一集中在 `/srv/tt-tactics/` 下，按职责分层并限定最小权限：

| 路径 | 职责 | 建议权限与属主 | 第 10 批运行依赖/挂载说明 |
| --- | --- | --- | --- |
| `/srv/tt-tactics/app/` | 仓库检出或发布目录（Compose 编排、`deploy/scripts/`、宿主机热备脚本） | 目录 `0750`，部署用户 | 宿主机 cron/systemd 调用 `backup-cron.sh` 与 `switch-web-release.sh` |
| `/srv/tt-tactics/releases/web/` | 静态前端版本化产物目录（每次发布独立子目录，带 `.tt-web-release` 标记，默认保留最近 5 版） | 目录 `0755`，文件 `0644`（父级 `/srv/tt-tactics` 须对 `caddy` 可遍历，如 `0751`/`0755` 或同组 `0750`） | 由 `deploy/scripts/switch-web-release.sh` 原子管理（仅清理自身标记目录，不碰无关目录与符号链接） |
| `/srv/tt-tactics/web` | 指向当前生效静态版本的原子软链接（Caddy `root * /srv/tt-tactics/web`） | 软链接，目标对 `caddy` 只读可遍历（无全局写） | `deploy` 与 `rollback` 原子切换，零半更新态 |
| `/srv/tt-tactics/data/` | SQLite 主库（`tt-tactics.sqlite` + WAL/SHM）与独立持久撤销账本（`revocation-ledger.sqlite`） | 目录 `0750`，文件 `0640`，属主与容器 `APP_UID:APP_GID` 对齐 | 读写挂载至容器 `/srv/tt-tactics/data`；严禁将撤销账本打包进主库热备或随主库回滚覆盖 |
| `/srv/tt-tactics/backups/` | SQLite 在线一致性热备（`.sqlite` + `.manifest.json`，本机保留 7 天） | 目录 `0750`，宿主机备份用户可写，容器只读 | 只读挂载至容器 `/srv/tt-tactics/backups:ro` |
| `/srv/tt-tactics/env/` | 宿主机受限环境变量文件（`server.env`） | 目录 `0700`，文件 `0600` | 由 Compose `env_file` 注入，严禁入库或打入镜像 |
| `/srv/tt-tactics/logs/` | 运维日志与独立热备状态目录（`/srv/tt-tactics/logs/backup-status/backup-status.json`） | 目录 `0750`，状态文件 `0640` | 状态目录单独只读挂载至容器 `/srv/tt-tactics/backup-status:ro`，与备份卷物理隔离 |
| `/srv/tt-tactics/caddy/` | 正式域名反向代理配置模板 | 目录 `0750` | 校验后同步 `/etc/caddy/Caddyfile` |

### 宿主机与容器运行依赖（第 10 批）

- **宿主机软件**：Docker Engine + Compose v2、Caddy v2、Node.js `>= 22.13.0`（供宿主机 `backup-cron.sh` 调用 `server/scripts/run-backup.mjs`）、`flock`（防并发热备重叠）；无需在生产机安装前端构建工具链（推荐在 CI 或本地构建静态包与版本化镜像）。
- **容器安全约束**：非 root `node`（`APP_UID`/`APP_GID` 严禁为 `0`）、`init: true`、`read_only: true`、`cap_drop: [ALL]`、`no-new-privileges:true`、`tmpfs /tmp`（`noexec,nosuid,size=64m`）、`cpus: "1.0"`、`mem_limit: 512m`、`pids_limit: 128`、`stop_grace_period: 15s`、`network_mode: host` + `HOST=127.0.0.1`。
- **备份与告警扩展接口**：
  - **本机在线热备**：`deploy/scripts/backup-cron.sh` → `server/scripts/run-backup.mjs` → `server/src/backup-runner.mjs`（SQLite 在线 `.backup()` + `integrity_check` + `foreign_key_check` + 7 天留存 + 独立状态文件更新）。
  - **30 天加密异地备份接口**：`server/src/backup-offsite.mjs`（AES-256-GCM 认证加密、防篡改与 30 天到期淘汰，默认禁用，第 10 批按需接入真实对象存储适配器并离线保管加密密钥）。
  - **六类去重告警接口**：`server/src/alerts.mjs`（覆盖 `downtime`、`tls_cert`、`resource_traffic`、`service_error`、`deploy_failed`、`backup_failed`，支持冷却去重、严重度升级穿透、恢复通知与敏感路径/密钥清洗；可通过 `ALERT_LOG_PATH` / `ALERT_STATE_PATH` 落盘 JSONL 或在第 10 批注入真实通知适配器）。
  - **Resend 免费套餐发信接口**：`server/src/resend-mailer.mjs` + `server/src/email-templates.mjs`（非生产仅允许 `mock` 禁止外发；生产必须显式 `MAIL_PROVIDER=resend`、持久 SQLite 日/月保守配额默认 `90/2700` 且硬上限锁定 `100/3000`、任何不确定网络错误保守计入额度、不截短长 `Retry-After`、并发串行限频、禁止跟随重定向；重置密码链接采用 `/#resetToken=...` 片段防日志与 `Referer` 泄露）。
  - **主库回退后的邮件额度对账**：`mail_quota_counters` 与 `mail_delivery_log` 随主库 `tt-tactics.sqlite` 持久保存；若主库从较早热备回退，本地当日/当月已发计数会随之回退，恢复上线前**必须核对 Resend 控制台当日/当月实际已发量**，按需临时调低 `MAIL_DAILY_LIMIT` / `MAIL_MONTHLY_LIMIT` 或校准计数，防止突破免费套餐 100/日、3000/月上限。

### SQLite 与 Drizzle 持久化约束

1. **宿主机持久化卷**：数据库文件与独立撤销账本必须挂载在宿主机 `/srv/tt-tactics/data/`，严禁写入容器临时层。
2. **非 root 权限对齐与新/旧文件权限基线**：
   - 后端服务（`server/src/index.mjs`）、独立迁移（`server/scripts/migrate.mjs`）及在线热备（`deploy/scripts/backup-cron.sh` 与直接执行 `node server/scripts/run-backup.mjs`）在入口启动早期均仅收紧进程 `umask` 至至少 `0027`（绝不放宽已有更严格 `umask`，如 `0077`），确保新建的主库、独立撤销账本、WAL/SHM、本地热备 `.sqlite`、`.manifest.json`、状态与告警文件权限默认不宽于 `0640`（新建目录不宽于 `0750`）。
   - **旧文件核验与按需收紧（不自动递归修改）**：升级前已存在的旧数据库、备份、状态或告警文件不会由程序自动递归改权。运维人员应按需先只读核验（如 `stat -c '%a %U:%G %n' /srv/tt-tactics/data/* /srv/tt-tactics/backups/* /srv/tt-tactics/logs/backup-status/*`），仅对确有过宽 `other` 权限（如 `0644`）的具体目标文件执行按需收紧（如 `chmod o-rwx <具体文件路径>`），切勿对整个目录无差别递归 `chmod` 或将已有更严格的 `0600` 文件放宽为 `0640`。
3. **单写实例与 WAL 模式**：SQLite 生产库启用 WAL 模式与 `busy_timeout`，避免多容器并发挂载写入同一数据库文件。
4. **先备份再迁移（含 `0005` 表重建与回退说明）**：严禁直接复制正在写入的 SQLite WAL 数据库文件；升级或执行 Drizzle 迁移（`node scripts/migrate.mjs`）前，必须先通过 `backup-cron.sh` 在 `/srv/tt-tactics/backups/` 生成一致性热备。增量迁移 `0005_username_and_optional_email.sql` 通过重建 `user` 表使 `email` 可空并新增 `username`/`username_normalized`/`pending_email`（迁移期间自动关闭外键级联并在完成后立即执行 `PRAGMA foreign_key_check`）；若需回退至 `0005` 前的旧版代码，须先停止后端容器并从升级前一致性热备还原主库（严禁覆盖独立撤销账本 `/srv/tt-tactics/data/revocation-ledger.sqlite`）。

---

## 3. 安全要求

- **运维身份与 SSH 认证**：使用专用非 root 运维账号管理服务器；仅允许 SSH 公钥认证，禁用 `root` 远程登录、密码登录及交互式认证；实际连接别名与密钥仅保存在各自本机 `~/.ssh/`。
- **网络与端口隔离**：
  - 云平台防火墙与宿主机防火墙双重收敛入站流量，仅开放必要的 SSH 与 Web 入口端口。
  - 所有容器服务**必须**仅绑定宿主机回环地址（`127.0.0.1`），严禁将内部或后端端口直接暴露到 `0.0.0.0`（避免 Docker 自动写入的防火墙规则绕过宿主机防火墙）。
- **运行模式与默认安全关闭**：
  - 明确区分 `development`（默认）、`closed-test`（封闭容器/回环测试）与 `production`（正式生产）三种模式；非生产严禁配置 `MAIL_PROVIDER=resend` 外发真实邮件。
  - 生产模式默认关闭，必须同时显式配置 `NODE_ENV=production`、`APP_RUNTIME_MODE=production`、`ENABLE_PRODUCTION_RUNTIME=true` 与显式 `MAIL_PROVIDER=resend`，且强制校验高熵 `AUTH_SECRET`、精确官方 `https://` `APP_ORIGIN`、独立 `REVOCATION_LEDGER_PATH`、真实 Resend 密钥（拒绝占位/mock 值与 `resend.dev` 沙箱发件域）与合法 `TRUST_PROXY=loopback`；任一缺失即启动失败关闭。
  - 生产模式默认强制独立撤销账本已存在（防恢复缺失账本时静默重建）；仅全新空库首次初始化时可临时显式设置 `REVOCATION_LEDGER_ALLOW_BOOTSTRAP=true`（完成后立即移除），且只要主库已存在 `ledger_sync_state` 或任意用户/会话/业务记录，即使误留 bootstrap 开关亦一律以 `LEDGER_MISSING` 失败关闭。
- **Host / Origin / 代理信任与 Cookie 防护**：
  - 生产态非健康检查接口强制校验精确 `Host` 与代理头（兼容回环 `GET /api/health` 探针），剥离不可信代理头；仅当 `TRUST_PROXY=loopback` 且真实 TCP 对端为回环地址时才采用 Caddy 注入的 `X-Real-IP` 或右侧可信 `X-Forwarded-For` 做限流与审计，防止伪造头绕过限流。
  - HTTPS 生产态普通会话使用 `__Secure-better-auth.session_token`（`HttpOnly; Secure; SameSite=Lax`），管理员 TOTP 短会话使用 `__Secure-tt_admin_session`（`HttpOnly; Secure; SameSite=Strict; Path=/api/admin`），并拒绝不安全同名降级 Cookie。
- **防暴力破解与系统维护**：启用 SSH 防暴力破解防护与系统自动安全更新；配置 Swap、系统日志及容器日志轮转上限，避免低内存 OOM 或日志占满磁盘。
- **HTTPS 上线门禁**：在正式域名完成解析并由 Caddy 启用自动 HTTPS 前，反向代理仅保留基础健康检查占位，拦截 `/api/*`，**不得**对外开放真实用户认证、会话 Cookie 或用户数据接口。

---

## 4. 维护与部署流程

### 4.1 变更与发布前置规则

- 所有涉及后端代码、容器编排、数据库迁移与部署文档的仓库变更，均遵循 [AGENTS.md](AGENTS.md) 的 PR 流程，从最新 `origin/main` 建立 `codex/` 分支，经审阅并合入 `main` 后再执行线上部署。
- 低内存服务器优先在本地或 CI 完成镜像构建与静态资源编译，避免在生产机上同时运行重型构建任务与线上服务。

### 4.2 正式域名与业务上线流程（第 10 批人工批准执行）

1. **域名与 HTTPS 就绪**：完成正式域名 DNS 解析后，基于 `/srv/tt-tactics/caddy/` 中的模板更新 `/etc/caddy/Caddyfile`，以 `caddy` 服务用户校验配置并平滑重载，由 Caddy 自动申请并续期 TLS 证书。
2. **准备运行环境**：在宿主机 `/srv/tt-tactics/env/server.env` 中维护生产环境变量文件（权限 `0600`），完成 Resend 正式域名验证与管理员 ID 核对。
3. **备份与迁移**：升级数据库结构前先在宿主机执行 `sh /srv/tt-tactics/app/deploy/scripts/backup-cron.sh` 生成 SQLite 在线热备，再受控执行迁移预检 `node scripts/migrate.mjs`。
4. **原子切换与版本化启动**：通过 `deploy/scripts/switch-web-release.sh deploy` 原子切换 `/srv/tt-tactics/web` 静态产物，并使用明确版本标签（`TT_SERVER_IMAGE`）启动仅绑定 `127.0.0.1` 的后端容器。
5. **上线验收**：按 [deploy/RELEASE-CHECKLIST.md](deploy/RELEASE-CHECKLIST.md) 核验 HTTPS 证书、健康检查、`/build-meta.json`、同源 `/api/*` 响应、Cookie 安全属性、真实邮件链接点击跳转、以及容器重启后的 SQLite 数据持久化。

### 4.3 日常运维操作原则

- **连接服务器**：通过本机 `~/.ssh/config` 中配置的别名接入，严禁在命令历史或仓库中明文传递凭据。
- **反向代理变更**：修改 Caddy 配置后先以 `caddy` 服务用户身份执行配置校验，再使用平滑重载（`reload`），避免以 `root` 校验导致日志文件权限异常。
- **容器与日志排查**：通过 `docker compose` 管理服务启停与日志查看，通过 `systemctl` 与 `journalctl` 查看宿主机服务状态与日志；如需临时调试仅监听 `127.0.0.1` 的内部端口，应使用 SSH 本地端口转发，不临时放开公网防火墙。

---

## 5. 当前状态与待办事项

当前已完成第一阶段服务器基础环境初始化，且仓库内 **第 1–8 批已全部合并至 `main`**（第 8 批 #47 已合并）；**第 9 批**已完成生产运行模式门禁（开发/封闭测试/生产）、Host/Origin/代理信任/限流防伪/安全 Cookie/响应头/异常脱敏硬化、Resend 免费套餐服务端适配（中文手机模板、持久日月保守限额、超时重试幂等去重与独立站邮件链接可用性）、Dockerfile/Compose/Caddy/版本化构建/静态原子切换脚本、受控迁移脚本与封闭容器真实 HTTP 联测工具（[deploy/CLOSED-VERIFICATION.md](deploy/CLOSED-VERIFICATION.md)），待评审合并。本机无 Docker Engine，且未接触生产服务器、公网 HTTPS 或真实 Resend 发信。

后续待完成事项（真实上线须维护者实机验证并另行授权）：

- [x] 第 1–8 批：核心同步、Better Auth 认证、独立站前端与离线补传、回收站与注销防复活、私有管理页、Docker 回环编排、热备/异地/告警与恢复演练（均已合并，第 8 批 #47）
- [x] 第 9 批：生产运行模式门禁与安全硬化、Resend 免费套餐适配与模板、版本化构建与静态原子切换、封闭容器联测工具与第 10 批运行契约文档（本批待合并，仅本地与模拟 fetch 核验）
- [ ] 第 10 批（实机验证与正式上线，须人工批准）：按 [deploy/CLOSED-VERIFICATION.md](deploy/CLOSED-VERIFICATION.md) 在实机完成 Docker 封闭联测与恢复演练，并按 [deploy/RELEASE-CHECKLIST.md](deploy/RELEASE-CHECKLIST.md) 完成正式域名解析、Caddy 自动 HTTPS、真实 Resend 发信域名配置、可选异地备份/告警通道接入与生产上线
