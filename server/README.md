# 独立站后端服务（`server/`）

本目录承载独立自托管站的 Node.js（ESM）后端服务，采用独立依赖与锁文件，与仓库根目录依赖、GitHub Pages 与 ChatGPT Site 保持隔离。

完整技术方案与八批串行演进计划见：

- [../BACKEND-PLAN.md](../BACKEND-PLAN.md)
- [../BACKEND-ROADMAP.md](../BACKEND-ROADMAP.md)
- [../DEPLOYMENT.md](../DEPLOYMENT.md)

## 当前范围（第 3 批：Better Auth 认证、邀请制、多设备会话与管理员 TOTP）

在第 1 批回环骨架与第 2 批核心云端同步（均已合并）的基础上，本批接入真实 Better Auth 认证与安全门禁：

- **运行与配置安全边界**：
  - 仅允许绑定本机回环地址（默认 `127.0.0.1:3001`）。
  - 认证密钥 `AUTH_SECRET`（或 `BETTER_AUTH_SECRET`）**无固定默认值**；未配置时默认拒绝访问（业务路由返回 `401`，`/api/auth/*` 与 `/api/admin/mfa/*`、`/api/admin/session*` 返回 `503`）。
  - 本批仅支持本机回环 + 内存模拟邮件验证，**严禁在 `NODE_ENV=production` 或非回环 `APP_ORIGIN` 下启用**。
- **增量持久化迁移（兼容第 2 批既有库）**：
  - 在不改写 `drizzle/0000_initial_sync.sql` 的前提下新增增量迁移 `drizzle/0001_auth_and_security.sql`，补充 Better Auth 核心表（`user`、`session`、`account`、`verification`）及安全表（`invite_codes`、`invite_redemptions`、`consumed_tokens`、`admin_mfa`、`admin_recovery_codes`、`admin_sessions`、`security_events`）。
  - `session.token`、`verification.identifier`、`invite_codes.code_hash`、`admin_recovery_codes.code_hash`、`admin_sessions.token_hash`、`consumed_tokens.token_hash` 均以单向摘要/HMAC 落库；管理员 TOTP 密钥以 AES-256-GCM 加密存储（`admin_mfa.secret_enc`），数据库与日志均不保存明文敏感链接、验证码或令牌。
- **邀请制注册、邮箱验证与账号安全**：
  - 默认邀请制注册（`AUTH_REGISTRATION_MODE=invite-only`），支持限次、限时、即时停用与 SQLite `BEGIN IMMEDIATE` 原子并发扣减；允许不同邮箱使用重复昵称。
  - 邮箱验证完成前禁止登录与全部云端业务读写（`/api/routines`、`/api/routines/import`、`/api/preferences` 均强制核验 `emailVerified === true`）；验证链接单次消费防重放。
  - 密码重置采用短时单用令牌，重置成功后立即撤销该账号全部普通会话与管理员会话并发送安全提醒。
  - 换绑邮箱须先校验当前密码，再经「原邮箱确认 → 新邮箱验证」两步完成，完成后撤销其他设备与管理员会话并向新旧邮箱同时发送安全提醒。
  - 异常安全提醒覆盖新设备/新环境登录、连续登录失败、密码修改/重置、换绑邮箱与管理员二次验证异常/恢复码消费；本地模拟邮件仅驻留内存供测试或封闭模拟读取，无任何公开取信 HTTP 端点。
- **多设备 30 天滑动会话**：
  - 普通用户会话默认 30 天有效期、按 1 天滑动窗口续期，并在业务接口请求中同步回传刷新 Cookie。
  - 提供多设备会话列表（仅返回不透明摘要与元信息，不暴露原始会话 Cookie 令牌）、单设备撤销（`POST /api/auth/revoke-session`）、撤销其他设备（`POST /api/auth/revoke-other-sessions`）、全部撤销（`POST /api/auth/revoke-sessions`）与登出（`POST /api/auth/sign-out`），严格按当前账号隔离。
- **管理员最小特权与 TOTP 短会话（不含第 7 批管理后台）**：
  - 管理员身份仅由服务端 `ADMIN_USER_IDS` 中的稳定用户 ID 指定，禁止客户端通过注册、资料更新或请求头自助提权。
  - 管理员须先完成密码校验 + `otpauth` TOTP 初始化与确认（`POST /api/admin/mfa/setup`、`POST /api/admin/mfa/confirm`），之后通过 TOTP（带时间步防重放）或一次性并发安全恢复码（`POST /api/admin/session/verify`）换取短管理会话 Cookie（默认 15 分钟，绑定父 Better Auth 会话，父会话撤销即级联失效），方可通过 `GET /api/admin/session` 进入管理权限范围；第 7 批管理页面与聚合接口（如 `/api/admin/overview`）本批不实现，仍返回 `404`。
- **同源校验与敏感请求限流**：
  - 所有写请求强制同源（`Origin` / `Referer` / `Sec-Fetch-Site`）校验，敏感认证与管理员 MFA 接口均启用速率限制（超限返回 `429` 与 `Retry-After`）。

## 本地运行、封闭模拟与测试

要求 Node.js `>= 22.13.0`。在 `server/` 目录内独立安装与运行，不触碰仓库根目录依赖：

```sh
cd server
npm ci
npm test
npm run sim:auth
```

- `npm test`：运行全量服务端测试（配置与安全门禁、共享契约、第 2 批同步与第 3 批认证/邀请/多设备/密码重置/换绑/管理员 TOTP/零明文泄露扫描）。
- `npm run sim:auth`：启动本机临时回环封闭模拟流程（随机临时密钥 + 临时 SQLite WAL 库 + 内存模拟邮件），端到端验证邀请注册、邮箱验证、云端套路同步、多设备单撤销与管理员 TOTP 短会话，不输出任何令牌、链接或邮箱。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 仅允许回环地址（`127.0.0.1`、`::1`、`localhost`） |
| `PORT` | `3001` | 监听端口（`0`–`65535`） |
| `DB_PATH` | `server/data/tt-tactics.sqlite` | SQLite 持久化文件路径（要求文件路径以支持 WAL） |
| `DB_BUSY_TIMEOUT_MS` | `5000` | SQLite `busy_timeout` 锁等待毫秒数（`100`–`60000`） |
| `AUTH_SECRET` | 无默认值 | 至少 32 位随机高熵密钥；未配置时认证与业务默认拒绝；禁止使用常见占位值 |
| `APP_ORIGIN` | 由回环监听地址派生 | 第 3 批仅允许本机回环 `http://` 源，非回环或 `NODE_ENV=production` 将拒绝启动 |
| `AUTH_REGISTRATION_MODE` | `invite-only` | 注册策略：`invite-only`（默认）/ `closed` / `open` |
| `ADMIN_USER_IDS` | 空 | 逗号分隔的服务端可信稳定管理员用户 ID 列表 |
| `SESSION_EXPIRES_IN_SECONDS` | `2592000`（30 天） | 普通用户多设备会话有效期（秒） |
| `SESSION_UPDATE_AGE_SECONDS` | `86400`（1 天） | 普通用户会话滑动续期触发间隔（秒） |
| `PASSWORD_RESET_TTL_SECONDS` | `900`（15 分钟） | 密码重置单次令牌有效期（`60`–`1800` 秒） |
| `EMAIL_VERIFICATION_TTL_SECONDS` | `1800`（30 分钟） | 邮箱验证/换绑令牌有效期（`60`–`3600` 秒） |
| `ADMIN_SESSION_TTL_SECONDS` | `900`（15 分钟） | 管理员 TOTP 短会话有效期（`60`–`1800` 秒） |

## 本批未验证边界

- 尚未接入真实外部发信服务（SMTP/邮件供应商）、正式域名、Caddy 自动 HTTPS 或真实线上生产环境（须待第 8 批及维护者另行授权）。
- 尚未实现回收站与注销防复活（第 6 批）及私有管理后台页面/汇总接口（第 7 批）；第 4 批已合并并新增可选 `X-TT-Expected-Account` 跨账号防误写校验（`409 ACCOUNT_MISMATCH`），第 5 批补充实战复盘 `404 ROUTINE_NOT_FOUND` 结构化错误码与并发 `round.id` 去重回归以支持离线补传与源删恢复。

## 目录结构

- `drizzle/`：`0000_initial_sync.sql`（第 2 批，未改写）、`0001_auth_and_security.sql`（第 3 批增量迁移）与 `_journal.json`。
- `src/config.mjs`：回环监听、数据库及第 3 批认证安全配置校验（无默认密钥、禁生产启用）。
- `src/crypto-utils.mjs`：HKDF 子密钥派生、HMAC-SHA256 摘要与 AES-256-GCM 密钥加解密。
- `src/db/schema.mjs` / `src/db/client.mjs`：Drizzle 表定义、SQLite WAL 打开与可重复增量迁移。
- `src/mailer.mjs`：仅内存可读的本地模拟邮件通道（零明文日志、无公开取信端点）。
- `src/rate-limit.mjs`：敏感认证与管理员 MFA 速率限制器。
- `src/invites.mjs`：邀请码 HMAC 存储与 `BEGIN IMMEDIATE` 原子并发扣减/回滚。
- `src/admin-auth.mjs`：服务端稳定 ID 管理员校验、`otpauth` TOTP、一次性恢复码与短管理会话。
- `src/auth.mjs`：Better Auth + `@better-auth/drizzle-adapter`（会话令牌 HMAC 摘要包装、哈希验证令牌、安全事件与异常提醒）。
- `src/contracts.mjs` / `src/sync-store.mjs`：第 1–2 批共享校验契约与业务同步事务层。
- `src/app.mjs` / `src/index.mjs`：Hono 路由、同源/限流/验证门禁与回环服务启动入口。
- `scripts/local-auth-sim.mjs`：本机封闭模拟全链路自检脚本（`npm run sim:auth`）。
- `test/*.test.mjs`：配置/安全门禁、契约、第 2 批同步与第 3 批认证安全自动化测试。
