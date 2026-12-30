# 独立站后端服务（`server/`）

本目录承载独立自托管站的 Node.js（ESM）后端服务，采用独立依赖与锁文件，与仓库根目录依赖、GitHub Pages 与 ChatGPT Site 保持隔离。

技术方案、分批验收记录与运维规范见：

- [../BACKEND-PLAN.md](../BACKEND-PLAN.md)
- [../BACKEND-ROADMAP.md](../BACKEND-ROADMAP.md)
- [../DEPLOYMENT.md](../DEPLOYMENT.md)

## 服务功能与运行约束

- **运行模式与配置安全边界（第 9 批硬化）**：
  - 仅允许绑定本机回环地址（默认 `127.0.0.1:3001`，生产模式同样强制回环）。
  - 明确区分 `development`（默认）、`closed-test`（封闭容器/回环测试）与 `production`（正式生产）三模式；生产默认安全关闭，须同时显式设置 `NODE_ENV=production`、`APP_RUNTIME_MODE=production`、`ENABLE_PRODUCTION_RUNTIME=true`，并强制校验高熵 `AUTH_SECRET`、正式公网精确 `https://` `APP_ORIGIN`、独立 `REVOCATION_LEDGER_PATH` 与 `MAIL_PROVIDER=resend`（拒绝模拟发信、拒绝 `resend.dev` 沙箱域与占位密钥）。
  - 认证密钥 `AUTH_SECRET`（或 `BETTER_AUTH_SECRET`）**无固定默认值**；非生产未配置时默认拒绝访问（业务路由返回 `401`，`/api/auth/*` 与 `/api/admin/*` 返回 `503`），生产未配置直接启动失败关闭。
  - 硬化 Host/Origin 校验（兼容回环 `GET /api/health` 与浏览器同源 `GET`）、回环代理信任（`TRUST_PROXY=loopback` + 右侧/真实 IP 防伪限流 + 按邮箱二次限流）、HTTPS `__Secure-tt_admin_session` 管理员 Cookie 防降级、同源跳转防开放重定向、统一安全响应头与异常脱敏。
- **Resend 免费套餐服务端适配与中文手机模板（第 9 批新增）**：
  - 增量迁移 `drizzle/0004_mail_delivery_and_quotas.sql` 新增 `mail_quota_counters` 与 `mail_delivery_log`（仅存 HMAC 摘要与去重键，零明文邮箱/令牌/链接）。
  - `src/resend-mailer.mjs` + `src/email-templates.mjs` 零新增 npm 依赖对接 Resend API，覆盖注册验证、重发验证、密码重置、两步换绑邮箱与全部安全提醒；中文手机响应式模板支持 `MAIL_BRAND_NAME` / `MAIL_SITE_URL` 配置与严格 HTML 转义；支持超时控制、有限重试、`Idempotency-Key` 幂等去重、SQLite 持久日/月保守限额保护（默认 `90/2700`）、限频与故障可恢复且零密钥/令牌泄露；并对崩溃重启或超时遗留的 `pending` 预留计数（`reserved_count`）及孤儿差额执行按原 UTC 日/月桶的 CAS 保守对账（转记 `uncertain` 并计入已发，不简单释放导致超发或同键重发，迟到回调不误扣并发在途预留），保留真实限制与可观测性；并确保全部邮件链接点击后在独立站前端（`web/`）直接可用。
- **增量持久化迁移（兼容第 2 批既有库）**：
  - 在不改写 `drizzle/0000_initial_sync.sql` 的前提下新增增量迁移 `drizzle/0001_auth_and_security.sql`，补充 Better Auth 核心表（`user`、`session`、`account`、`verification`）及安全表（`invite_codes`、`invite_redemptions`、`consumed_tokens`、`admin_mfa`、`admin_recovery_codes`、`admin_sessions`、`security_events`）。
  - `session.token`、`verification.identifier`、`invite_codes.code_hash`、`admin_recovery_codes.code_hash`、`admin_sessions.token_hash`、`consumed_tokens.token_hash` 均以单向摘要/HMAC 落库；管理员 TOTP 密钥以 AES-256-GCM 加密存储（`admin_mfa.secret_enc`），数据库与日志均不保存明文敏感链接、验证码或令牌。
- **用户名注册、选填邮箱与认证安全（B 批扩展）**：
  - 通过 Better Auth 自定义扩展插件（`src/username-auth-plugin.mjs`）复用 Better Auth 密码哈希、会话 Cookie、数据库钩子与既有安全防护，提供 `POST /api/auth/sign-up/username`、`POST /api/auth/sign-in/identifier`、`POST /api/auth/set-username` 与 `POST /api/auth/bind-email`，零虚构邮箱。
  - 前后端共用 `lib/auth/username.mjs` 校验与规范化规则：固定唯一用户名，支持中文、英文字母、数字、`_` 和 `-`，2–24 码点，首尾 `trim`，禁止内部空格/表情/`@` 及官方保留名（`admin`、`管理员`、`官方客服` 等）；英文登录与判重不区分大小写，并由 SQLite `UNIQUE` 索引（`user_username_normalized_unique`）保证并发唯一。显示昵称（`name`）独立可重复可修改，默认等于用户名。
  - 无邮箱或选填邮箱注册均自动登录并立即可用云端同步；保留真实 `emailVerified` 状态，未验证邮箱存于 `pending_email`（防未验证邮箱抢绑/接管；已登录态在设置调用 `POST /api/auth/bind-email` 须验证当前密码、受按账号与目标邮箱双维度限流及 `X-TT-Expected-Account` 会话隔离保护；若 `pending_email` 已落库但发信失败，保留待验证地址并返回 `pendingEmailSaved: true` 供前端同步展示并支持重发或修改），仅已验证邮箱支持邮件自助找回密码。验证链接单用、限时并受停用/注销防护；完成验证后同账号其他旧验证链接立即失效且不签发新会话；点击有效验证链接后在打开链接浏览器安全建立会话（跨设备自动登录、同账号保持会话、不同在登账号不覆盖原会话且提示切换、绝不绕过管理员 TOTP）。
  - 提供公开最小只读接口 `GET /api/auth/registration-policy`（强制 `no-store`，仅返回 `{ mode }`，数据库异常时 `503` 失败关闭），供独立站前端按当前模式联动注册表单，服务端在 `POST /api/auth/sign-up/username` 始终执行最终裁决（含关闭注册竞态统一返回 `403 REGISTRATION_CLOSED`）。
  - 旧邮箱账号（含历史未验证邮箱账号）照常登录并在设置中一次性补填固定用户名，保留全部套路、笔记、实战与偏好关联；已有 `user.email` 属于受保护的既有登录标识，在注册选填、绑定与验证完成时均检出占用并返回 `409 EMAIL_ALREADY_IN_USE`（提示使用原账号登录，绝不清空、自动转移或合并其他账号的原有 `user.email` 或不同待验证地址）；新账号的 `pending_email` 仍不独占，保持防抢绑。新注册入口统一收口至 `POST /api/auth/sign-up/username`（用户名必填、选填邮箱进入 `pending_email` 待验证，生产默认 `invite-only` 受邀请码门禁保护并兼容 `open` / `closed` 注册模式），旧 `POST /api/auth/sign-up/email` 仅邮箱直注入口已关闭（返回 `400 EMAIL_SIGNUP_DISABLED`）；登录限流按账号内部稳定 `user.id` 聚合，用户名/邮箱/大小写别名无法绕过限流；无邮箱账号支持通过用户名确认发起注销。
  - 增量迁移 `drizzle/0005_username_and_optional_email.sql`（通过受控表重建使 `user.email` 可空并新增 `username`、`username_normalized`、`pending_email`；`src/db/client.mjs` 在迁移期间临时关闭外键级联并在迁移后立即执行 `PRAGMA foreign_key_check`）。升级前须先执行 `backup-cron.sh` 热备；如需回退至 `0005` 之前的版本，须停止服务并恢复升级前一致性热备（严禁覆盖独立撤销账本 `revocation-ledger.sqlite`）。
- **邀请制注册与账号安全**：
  - 默认邀请制注册（`AUTH_REGISTRATION_MODE=invite-only`），支持 6 位邀请码（不区分大小写）与旧码、限次、限时、即时停用与 SQLite `BEGIN IMMEDIATE` 原子并发扣减；允许不同账号使用重复昵称。
  - 密码重置采用短时单用令牌（仅已验证邮箱可发起），重置成功后立即撤销该账号全部普通会话与管理员会话并发送安全提醒；旧版 `GET /api/auth/reset-password/*` 跳转入口对非法百分号编码或畸形令牌统一做受控 `400 INVALID_TOKEN` 拦截。
  - 换绑邮箱须先校验当前密码，再经「原邮箱确认 → 新邮箱验证」两步完成，完成后撤销其他设备与管理员会话并向新旧邮箱同时发送安全提醒；若第二步提交时目标邮箱被并发占用触发唯一约束冲突，统一映射为 `409 EMAIL_CHANGE_CONFLICT` 可恢复业务提示且不泄露目标归属或数据库细节，原绑定邮箱与会话保持不变。
  - 异常安全提醒覆盖新设备/新环境登录、30 分钟滑动时间窗内连续登录失败（达 3 次告警、登录成功即时重置、过期记录自动清理，同时保持登录速率限制）、密码修改/重置、换绑邮箱与管理员二次验证异常/恢复码消费（仅向已验证邮箱发送）；本地模拟邮件仅驻留内存供测试或封闭模拟读取，无任何公开取信 HTTP 端点。
- **多设备 30 天滑动会话**：
  - 普通用户会话默认 30 天有效期、按 1 天滑动窗口续期，并在业务接口请求中同步回传刷新 Cookie。
  - 提供多设备会话列表（仅返回不透明摘要与元信息，不暴露原始会话 Cookie 令牌）、单设备撤销（`POST /api/auth/revoke-session`）、撤销其他设备（`POST /api/auth/revoke-other-sessions`）、全部撤销（`POST /api/auth/revoke-sessions`）与登出（`POST /api/auth/sign-out`），严格按当前账号隔离。
- **管理员最小特权、TOTP 短会话与第 7 批私有管理接口**：
  - 管理员身份仅由服务端 `ADMIN_USER_IDS` 中的稳定用户 ID 指定，禁止客户端通过注册、资料更新或请求头自助提权。
  - 管理员须先完成密码校验 + `otpauth` TOTP 初始化与确认（`POST /api/admin/mfa/setup`、`POST /api/admin/mfa/confirm`），之后通过 TOTP（带时间步防重放）或一次性并发安全恢复码（`POST /api/admin/session/verify`）换取短管理会话 Cookie（默认 15 分钟，`HttpOnly` + `SameSite=Strict` + `Path=/api/admin`，绑定当前父 Better Auth 会话，父会话撤销即级联失效）。
  - 增量迁移 `drizzle/0003_admin_panel_and_metrics.sql` 在不改写 `0000`/`0001`/`0002` 的前提下新增 `account_controls`、`site_settings`、`daily_active_users`、`feature_usage_daily` 与 `admin_audit_logs` 表。
  - 新增并统一门禁保护 `GET /api/admin/overview`、`GET /api/admin/users`、`POST /api/admin/users/:userId/disable`、`POST /api/admin/users/:userId/enable`、`GET /api/admin/invites`、`POST /api/admin/invites`、`POST /api/admin/invites/:inviteId/disable`、`GET /api/admin/settings`、`PUT /api/admin/settings/registration`；全部 `/api/admin/*` 响应强制 `Cache-Control: private, no-store, no-cache, must-revalidate`、`Pragma: no-cache`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex, nofollow, noarchive` 与同源/防跨站校验。
  - 账号停用立即撤销目标账号全部普通会话与管理会话，并写入独立持久撤销账本（`ACCOUNT_DISABLED` / `ACCOUNT_ENABLED`）防止热备回滚复活（永久注销墓碑始终优先，停用前旧会话在恢复启用后仍不可复活；禁止管理员自停；启停提交成功后安全通知邮件失败不会掩盖已提交结果，保留管理响应头并返回脱敏通知状态）；邀请码创建明文仅返回一次、库中仅存 HMAC 摘要；注册三模式（`open` / `invite-only` / `closed`）实时生效并持久化。
  - 账号列表与邀请码列表均支持 `limit` / `offset` 完整翻页；`/api/admin/users` 分离账号状态（`active` / `disabled` / `pending_deletion`）与邮箱状态（`verified` / `pending` / `unbound`，含 `pendingEmailMasked` 与待验证邮箱检索），按严格白名单仅返回账号状态、脱敏邮箱与在线会话数（不查询也不返回逐人套路数或复盘数），日/周/月活、注册量、功能次数、套路/复盘总量与真实邮件日/月发信额度（含已用、预留、上限与 `mock`/读取异常不可用态）仅在 `/api/admin/overview` 全站汇总输出；注册模式与账号停用状态读取遇数据库异常时强制失败关闭（`503 AUTH_STORAGE_UNAVAILABLE`），正常无设置记录时沿用初始配置；实时性能（无样本为 `null`）与如实反映真实/未知状态的最近备份信息不暴露宿主机绝对路径；严禁返回私人业务正文或提供代登接口（相关探针均返回 `404`）。
- **第 6 批 30 天回收站、7 天注销冷静期与独立持久撤销账本**：
  - 增量迁移 `drizzle/0002_trash_and_account_deletion.sql` 在不改写 `0000`/`0001` 的前提下为 `routines` 增加 `deleted_at`/`purge_after` 与索引，并新增 `account_deletions` 与 `ledger_sync_state` 表。
  - `DELETE /api/routines`（保持双版本校验与返回形态）将套路软删除至 30 天回收站；新增 `GET /api/routines/trash`、`POST /api/routines/trash/restore`、`DELETE /api/routines/trash`（双版本彻底删除）、`POST /api/routines/trash/empty`，严格按账号隔离且绝不影响在用套路；满 30 天即精确拒绝恢复（`410 TRASH_ITEM_EXPIRED`）并由启动与定时维护任务自动清理。
  - 新增 `GET /api/account/export`（导出含标准 v1–v7 `routineLibrary`、回收站、偏好与非敏感账号信息的完整 JSON）、`GET /api/account/deletion`、`POST /api/account/deletion/request`（须验证当前密码并确认账号标识（有已验证邮箱时填邮箱，否则填用户名，旧账号无用户名时回退到原邮箱），已启用 TOTP 的管理员同时校验动态码/恢复码，立即撤销其他设备与管理员会话并进入 7 天冷静期）与 `POST /api/account/deletion/cancel`（7 天内可撤销；满 7 天即时阻断访问并彻底清除全表数据）。
  - 独立持久撤销账本（`src/revocation-ledger.mjs`，默认独立于 `DB_PATH` 的 SQLite 文件，WAL + `synchronous=FULL` + HMAC 链与元数据封印）仅存储不可逆 HMAC 摘要，覆盖已注销账号墓碑、注销申请（保留原 7 天截止日）与冷静期撤销状态（彻删优先），以及存活账号的旧密码、单/多/全设备会话、管理员短会话、一次性恢复码、消费令牌与旧邮箱撤销；遵循「先持久化独立账本再变更主库」跨库失败关闭顺序，`startServer` 与 `createAuthService` 在开放访问前强制校验账本并按最新状态幂等重放，缺失/损坏/篡改/截断/错密钥均拒绝启动。
- **第 8 批在线热备、加密异地/去重告警接口与恢复演练**：
  - `src/backup-runner.mjs` 与 `scripts/run-backup.mjs`（`npm run backup:run`）基于 SQLite 在线 `.backup()` API 生成一致性热备，自动执行 `PRAGMA integrity_check` / `foreign_key_check` / 核心表核验并生成 SHA-256 清单，默认本机保留 7 天，且严禁将独立持久撤销账本打包进主库热备。
  - `src/metrics.mjs` 读取最近备份状态时优先以权威状态文件（`BACKUP_STATUS_PATH` 或向后兼容的 `BACKUP_DIR/backup-status.json`）为准：默认部署（Compose/Dockerfile/cron/env 示例）将状态文件独立置于 `/srv/tt-tactics/logs/backup-status/backup-status.json` 并单独只读挂载到容器 `/srv/tt-tactics/backup-status:ro`；备份目录发生 `chmod 0500/0000`、`mkdir`/列目录/清理失败时仍可写入 `status: "failed"` 并派发告警，确保旧成功 `.sqlite` 文件仍在时 `/admin` 明确显示失败且清洗宿主机路径；即使状态文件自身写入失败（例如双卷同时不可写），脚本仍返回非零退出码并派发 `sqlite-hot-backup` 与 `sqlite-backup-status-write` 告警（双卷均坏时 `/admin` 无法看到更新状态，须依赖告警与定时任务监控）。
  - `src/backup-offsite.mjs` 定义 30 天加密异地备份契约（AES-256-GCM 认证加密、防篡改/防错密钥失败关闭、30 天到期清理），内置禁用适配器与本地加密目录模拟适配器（零外部云请求）。
  - `src/alerts.mjs` 定义六类运维告警（`downtime`、`tls_cert`、`resource_traffic`、`service_error`、`deploy_failed`、`backup_failed`）与冷却期去重抑制、严重度升级穿透、恢复通知及路径/密钥清洗契约。
  - `scripts/verify-restore.mjs`（`npm run verify:restore`）覆盖热备回滚后注销账号、停用账号（含重新启用后旧会话）、普通单设备撤销与普通登出会话、旧密码与一次性恢复码全部零复活，以及缺失/篡改账本阻断启动、重复重放 100% 幂等与失败热备覆盖旧成功文件展示。
  - `Dockerfile` 与 `Dockerfile.dockerignore` 以非 root `node` 用户运行，默认仅监听 `127.0.0.1:3001`，配合 `deploy/docker-compose.yml` 与 `deploy/caddy/` 实现仅回环同源部署；服务入口（`src/index.mjs`）、独立迁移（`scripts/migrate.mjs`）及热备入口（`scripts/run-backup.mjs` / `deploy/scripts/backup-cron.sh`）在启动早期仅收紧 `umask` 至至少 `0027`（不放宽已有更严格权限如 `0077`），确保新建主库/账本/WAL/SHM/备份/清单/状态/告警文件不宽于 `0640`（历史旧文件不自动递归改权，须人工核验后按需对具体文件 `chmod o-rwx` 收紧）。
- **同源校验与敏感请求限流**：
  - 所有写请求强制同源（`Origin` / `Referer` / `Sec-Fetch-Site`）校验，敏感认证与管理员 MFA 接口均启用速率限制（超限返回 `429`、`Retry-After` 与精确中文等待时长提示）。
  - 注册限流采用双层可配置保护：单网络出口（IP）默认 `15 分钟 30 次`（兼顾球馆/校园/共享 Wi-Fi 等多用户共用出口），并另设全站总上限保护默认 `15 分钟 180 次`（按单机 SQLite 单写实例、密码哈希 CPU 开销与邮件免费额度上限选取的保守可配置技术阈值，**不等同于生产实测容量**，可按目标主机规格通过环境变量调整），同时保留邀请码猜测失败限流与选填邮箱目标限流。

## 本地运行、封闭模拟与测试

要求 Node.js `>= 22.13.0`。从仓库根目录开始，在 `server/` 内安装独立依赖。以下示例使用 POSIX shell 和临时样例库：

```sh
cd server
npm ci
npm test
sample_dir="$(mktemp -d)" || exit 1
npm run migrate -- --db-path "$sample_dir/sample.sqlite"
npm run sim:auth
npm run verify:closed
npm run backup:run -- --db-path "$sample_dir/sample.sqlite" --backup-dir "$sample_dir/backups"
npm run verify:restore
```

- `npm test`：运行全量服务端测试（第 1–9 批：配置与三模式门禁、共享契约、同步、认证安全、回收站/注销防复活、私有管理门禁/隐私审计、热备/异地/告警/恢复演练、Host/代理防伪/安全 Cookie、Resend 模拟 `fetch` 与持久配额/模板/链接及静态原子切换审计）。
- `npm run migrate`：执行受控幂等 Drizzle 迁移与 WAL 完整性预检（零敏感路径输出）。
- `npm run sim:auth`：启动本机临时回环封闭模拟流程（随机临时密钥 + 临时 SQLite WAL 库 + 内存模拟邮件），端到端验证邀请注册、邮箱验证、云端套路同步、多设备单撤销与管理员 TOTP 短会话，不输出任何令牌、链接或邮箱。
- `npm run verify:closed`：启动 `APP_RUNTIME_MODE=closed-test` 回环服务与进程内注入模拟邮箱（严禁公开测试端点），执行真实 HTTP 注册/验证/登录/退出、同步增改/409 冲突、离线补传去重与源删恢复、回收站/注销冷静期、管理员 TOTP 隔离与零明文令牌落盘/日志审计（可在实机只读非 root 容器内直接运行，见 [../deploy/CLOSED-VERIFICATION.md](../deploy/CLOSED-VERIFICATION.md)）。
- `npm run backup:run`：执行一次 SQLite 在线一致性热备、完整性校验、7 天轮转清理并更新状态 JSON（支持 `--simulate-failure` 模拟失败）。
- `npm run verify:restore`：执行本地在线热备 → 注销账号、停用账号、普通撤销/登出会话、密码重置与恢复码消费 → 模拟备份失败覆盖旧成功文件 → 回滚旧热备 → 校验缺失/篡改账本失败关闭 → 多次幂等重放 → 零复活验证闭环演练。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 仅允许回环地址（`127.0.0.1`、`::1`、`localhost`） |
| `PORT` | `3001` | 监听端口（`0`–`65535`） |
| `APP_RUNTIME_MODE` | `development` | 运行模式：`development` / `closed-test` / `production` |
| `ENABLE_PRODUCTION_RUNTIME` | `false` | 生产模式显式启用开关；须与 `NODE_ENV=production` + `APP_RUNTIME_MODE=production` 同时生效 |
| `TRUST_PROXY` | 非生产 `none` / 生产 `loopback` | 代理信任策略：仅支持 `none` 或 `loopback`（防伪造 `X-Forwarded-For` 绕过限流） |
| `DB_PATH` | `server/data/tt-tactics.sqlite` | SQLite 持久化文件路径（要求文件路径以支持 WAL） |
| `DB_BUSY_TIMEOUT_MS` | `5000` | SQLite `busy_timeout` 锁等待毫秒数（`100`–`60000`） |
| `AUTH_SECRET` | 无默认值 | 至少 32 位高熵随机密钥；非生产未配置默认拒绝，生产未配置直接启动失败 |
| `APP_ORIGIN` | 非生产由回环地址派生；生产必填 | 非生产仅允许回环 `http://`；生产必须为正式精确 `https://` 域名源 |
| `MAIL_PROVIDER` | 非生产 `mock` / 生产必填 `resend` | 非生产仅允许 `mock`（禁外发）；生产必须显式设置 `resend` |
| `RESEND_API_KEY` | 空 | `MAIL_PROVIDER=resend` 时必填，须为 `re_` 开头的高熵真实非占位密钥（拒绝 mock/fake/test/placeholder 等） |
| `MAIL_FROM` | 空 | `MAIL_PROVIDER=resend` 时必填，生产须为已验证正式域名（禁止 `resend.dev`） |
| `MAIL_BRAND_NAME` | `乒乓球发接发技战术平台` | 中文邮件模板品牌名（严格转义） |
| `MAIL_SITE_URL` | 缺省等于 `APP_ORIGIN` | 邮件模板中展示的站点地址（生产须与 `APP_ORIGIN` 一致） |
| `MAIL_REPLY_TO` | 空 | 可选回复邮箱地址 |
| `MAIL_DAILY_LIMIT` | `90` | SQLite 持久每日发信保守上限（`1`–`100`，不可超免费套餐 `100/日`；主库回退后须与 Resend 控制台对账） |
| `MAIL_MONTHLY_LIMIT` | `2700` | SQLite 持久每月发信保守上限（`1`–`3000`，不可超免费套餐 `3000/月`；主库回退后须与 Resend 控制台对账） |
| `MAIL_TIMEOUT_MS` | `8000` | 单次 Resend 请求超时毫秒数（`1000`–`30000`） |
| `MAIL_MAX_RETRIES` | `2` | 瞬态故障/429 有限重试次数（`0`–`3`，重试复用同一 `Idempotency-Key`） |
| `AUTH_REGISTRATION_MODE` | `invite-only` | 注册策略：`invite-only`（默认）/ `closed` / `open` |
| `RATE_LIMIT_SIGNUP_IP_WINDOW_SECONDS` | `900`（15 分钟） | 注册单网络出口（IP）限流窗口（`60`–`86400` 秒） |
| `RATE_LIMIT_SIGNUP_IP_MAX` | `30` | 注册单网络出口（IP）窗口内最大尝试次数（`1`–`1000`） |
| `RATE_LIMIT_SIGNUP_GLOBAL_WINDOW_SECONDS` | `900`（15 分钟） | 注册全站保护限流窗口（`60`–`86400` 秒） |
| `RATE_LIMIT_SIGNUP_GLOBAL_MAX` | `180` | 注册全站保护窗口内最大尝试次数（`1`–`10000`，不得小于单 IP 上限；保守技术阈值，按生产容量按需调整） |
| `ADMIN_USER_IDS` | 空 | 逗号分隔的服务端可信稳定管理员用户 ID 列表 |
| `SESSION_EXPIRES_IN_SECONDS` | `2592000`（30 天） | 普通用户多设备会话有效期（秒） |
| `SESSION_UPDATE_AGE_SECONDS` | `86400`（1 天） | 普通用户会话滑动续期触发间隔（秒） |
| `PASSWORD_RESET_TTL_SECONDS` | `900`（15 分钟） | 密码重置单次令牌有效期（`60`–`1800` 秒） |
| `EMAIL_VERIFICATION_TTL_SECONDS` | `1800`（30 分钟） | 邮箱验证/换绑令牌有效期（`60`–`3600` 秒） |
| `ADMIN_SESSION_TTL_SECONDS` | `900`（15 分钟） | 管理员 TOTP 短会话有效期（`60`–`1800` 秒） |
| `REVOCATION_LEDGER_PATH` | 非生产可派生；生产必填独立路径 | 独立持久撤销账本文件路径（禁止与 `DB_PATH` 相同或使用 `:memory:`） |
| `REVOCATION_LEDGER_REQUIRE_EXISTING` | 非生产 `false` / 生产 `true` | 生产默认强制要求账本已存在；任何已有数据/已恢复主库缺失账本均阻断启动，禁止静默重建 |
| `REVOCATION_LEDGER_ALLOW_BOOTSTRAP` | `false` | 仅生产全新空库首次初始化账本时临时设为 `true`，完成后须移除；主库已有任意数据时仍拒绝重建 |
| `TRASH_RETENTION_SECONDS` | `2592000`（30 天） | 回收站保留期（秒，60 秒–365 天） |
| `ACCOUNT_DELETION_GRACE_SECONDS` | `604800`（7 天） | 账号注销冷静期（秒，60 秒–90 天） |
| `CLEANUP_INTERVAL_MS` | `900000`（15 分钟） | 过期回收站与到期注销自动清理间隔毫秒数（`0` 仅禁用定时，不禁用启动/实时校验） |
| `BACKUP_STATUS_PATH` | 空（未配置） | 可选：热备状态 JSON 文件路径；未配置或文件不存在时管理页如实显示 `unknown` |
| `BACKUP_DIR` | 空（未配置） | 可选：热备文件目录路径；未配置或无备份文件时管理页如实显示 `unknown`，且不向前端暴露绝对路径 |

若测试读取仓库文件时报告 `ENOENT`，且路径里的空格显示为 `%20`，可在路径不含空格的临时副本中复测。保留原项目目录和本地配置。

## 验证与发布边界

本地测试使用隔离数据与模拟邮件。Docker 复测见[封闭联测指南](../deploy/CLOSED-VERIFICATION.md)，生产状态核对见[部署规范](../DEPLOYMENT.md)。线上操作须另行授权。

## 目录结构

- `Dockerfile` / `Dockerfile.dockerignore`：非 root（禁止 `APP_UID/GID=0`）、仅回环默认、OCI 版本标签、`STOPSIGNAL SIGTERM` 与带超时内置健康检查的生产级容器构建定义。
- `drizzle/`：`0000_initial_sync.sql`（第 2 批）、`0001_auth_and_security.sql`（第 3 批）、`0002_trash_and_account_deletion.sql`（第 6 批）、`0003_admin_panel_and_metrics.sql`（第 7 批）、`0004_mail_delivery_and_quotas.sql`（第 9 批邮件配额与幂等日志增量迁移）、`0005_username_and_optional_email.sql`（用户名与选填邮箱）与 `meta/_journal.json`。
- `src/config.mjs`：开发/封闭测试/生产三模式门禁、回环监听、代理信任、Resend 发信配置、数据库、回收站/注销周期、独立撤销账本与备份状态路径校验。
- `src/email-templates.mjs` / `src/resend-mailer.mjs` / `src/mailer.mjs`：中文手机响应式转义模板、Resend 免费套餐适配（超时有限重试、`Idempotency-Key` 去重、SQLite 持久日月保守配额）与非生产内存模拟邮件通道。
- `src/crypto-utils.mjs`：HKDF 子密钥派生、HMAC-SHA256 摘要与 AES-256-GCM 密钥加解密。
- `src/revocation-ledger.mjs`：独立持久撤销账本（HMAC 哈希链、完整性封印、跨库失败关闭、账号启停防复活与热备恢复幂等重放）。
- `src/account-deletion.mjs`：注销前完整 JSON 导出、7 天冷静期申请/撤销、到期实时阻断与彻底清理。
- `src/metrics.mjs`：进程内有界滑动窗口性能统计与权威备份状态读取（优先读取 `BACKUP_STATUS_PATH` 或 `BACKUP_DIR/backup-status.json`，失败不被旧成功文件掩盖且清洗宿主机路径）。
- `src/backup-runner.mjs` / `src/backup-offsite.mjs` / `src/alerts.mjs`：SQLite 在线一致热备与 7 天留存、30 天 AES-256-GCM 加密异地备份契约、六类运维告警去重抑制分发器。
- `src/admin-service.mjs`：第 7 批私有管理聚合统计、脱敏账号启停、邀请码管理与注册三模式实时开关。
- `src/db/schema.mjs` / `src/db/client.mjs`：Drizzle 表定义、SQLite WAL 打开与可重复增量迁移。
- `src/rate-limit.mjs`：敏感认证（含 IP 与邮箱双维度）、管理员 MFA 与管理操作速率限制器。
- `src/invites.mjs`：邀请码 HMAC 存储、`BEGIN IMMEDIATE` 原子并发扣减/回滚与状态查询。
- `src/admin-auth.mjs`：服务端稳定 ID 管理员校验、`otpauth` TOTP、一次性恢复码与短管理会话。
- `src/auth.mjs`：Better Auth + `@better-auth/drizzle-adapter`（会话令牌 HMAC 摘要包装、停用拦截、动态注册模式、独立账本联防、Resend/模拟发信与可点击独立站链接构造）。
- `src/contracts.mjs` / `src/sync-store.mjs`：共享校验契约、业务同步事务与 30 天回收站存储层。
- `src/app.mjs` / `src/index.mjs`：Hono 路由、Host/Origin/代理防伪与安全响应头、HTTPS `__Secure-tt_admin_session`、异常脱敏、性能采集、启动前防复活重放门禁、自动清理定时调度与回环服务启动入口。
- `scripts/migrate.mjs` / `scripts/local-auth-sim.mjs` / `scripts/closed-e2e-verify.mjs` / `scripts/run-backup.mjs` / `scripts/verify-restore.mjs`：受控迁移预检、本机封闭认证模拟、封闭容器真实 HTTP 联测、在线热备与热备恢复防复活演练脚本。
- `test/*.test.mjs`：第 1–9 批全量服务端测试。
