# 独立自托管站前端入口（`web/`）

本目录承载独立自托管站的前端 Vite 入口，直接共享 [app/rally/](../app/rally/) 品牌工作台与 [lib/table-tennis/](../lib/table-tennis/) 物理/技战术引擎，与 GitHub Pages（`pages/`、`docs/`）和 ChatGPT Site（`app/page.tsx`）保持存储与发布隔离。

技术方案、分批验收记录与后端文档见：

- [../BACKEND-PLAN.md](../BACKEND-PLAN.md)
- [../BACKEND-ROADMAP.md](../BACKEND-ROADMAP.md)
- [../server/README.md](../server/README.md)

## 功能与数据隔离

- **游客本地完整工作流与安全迁入（第 4 批已合并）**：无需登录即可在当前浏览器本地库（`tt-tactics:web:guest:v1`）与游客偏好区完整使用全部核心功能；手机未登录状态在顶栏保留人像图标与「登录」文字且 360–430px 零横向溢出；登录后显式三选一迁入（默认保留本机副本、确定性 `importId` 幂等重试、失败绝不删、清除前核验实时云端完整匹配与快照绑定、跨标签锁与 `X-TT-Expected-Account` 防误写）；仅当游客真实完成套路库实操教程（成功保存或教程最终明确不保存）且成功迁入新注册账号时沿用套路库教程完成态（跳过或历史仅 `tour-seen` 不继承、不迁移「自己编」引导，保留手动重看，存储访问异常不阻断已成功迁移，不改动游客草稿与服务端账号状态）。
- **真断网重开与按账号隔离离线缓存（第 5 批）**：
  - `web/build.mjs` 将精确构建的静态壳文件（`web-assets/*.js` / `.css`）及版本化品牌图标/PWA 清单（`icon-v4.svg`、`apple-touch-icon-180-v4.png`、`icon-192-v4.png`、`icon-512-v4.png`、`icon-maskable-512-v4.png`、`manifest.webmanifest`）注入 `web/dist/sw.js` 预缓存清单，应用名称与安装短名统一为「柠的套路」，保证首次访问后即可真断网重开；Service Worker 仍严格绕过全部 `/api/*`、非 `GET`、跨源与 `no-store` / `private` 响应。
  - 工作台「更多」菜单与套路笔记本内提供同步的「默认进入套路笔记本」无障碍开关（默认关、说明「下次打开网站时生效」），仅在当前设备 `localStorage` 按 `web:guest` 与 `web:user:<accountId>` 隔离持久化、不上云，且自动避让邮件链接落地、账号迁移弹窗、离线冲突与会话过期等高优先级流程。
  - 「账号 → 我的球员设置」可保存新套路默认的我方持拍手与正反手胶皮。工作台「双方设置」可临时调整本条套路，或主动保存我方配置为默认。新草稿缺省右手双反，已有草稿和历史套路沿用原配置。游客默认留在当前浏览器，账号默认在设备间同步。
  - 账号离线保存会立即在本机生效并在联网后补传。云端版本有变化时，在球员设置中选择采用云端或覆盖本次修改的字段。退出前会提示待同步设置，套路 JSON 备份不含个人默认和接法偏好。
  - 每个已登录账号拥有独立 IndexedDB 数据库（`tt-tactics:web:account:<accountId>:v1`，存放套路缓存、偏好缓存与离线队列）及独立草稿桶（`web:user:<accountId>`）；仅在 `localStorage` 保存非敏感会话延续元数据（绝不保存令牌或密码），支持真断网重开直接读取当前账号本地缓存。
- **实战持久排队、自动重试与按 `round.id` 去重（第 5 批）**：
  - 新增实战采用写前持久化队列（`queueId = "round:" + round.id`），离线刷新或重开页面不丢失；联网、回到前台、启动与指数退避定时自动补传，支持手动「立即重试」，并在界面清晰展示待传、补传中、重试中、失败、源套路已删与待重登状态。
  - 结合跨标签独占锁与服务端 `BEGIN IMMEDIATE` 原子写入，在应答丢失与并发补传场景下严格按 `round.id` 去重。
- **离线套路编辑与版本冲突处理（第 5 批）**：
  - 离线编辑套路安全保留在当前账号本机草稿，不静默覆盖云端；恢复联网保存若遇远端 `409` 版本冲突，保持远端数据不被覆盖并支持通过「另存一条」保存。
- **主动退出显式三选一与彻底清理（第 5 批）**：
  - 主动退出前强制展示「先同步待传实战 / 先导出 v1–v7 JSON 备份并两步确认 / 放弃本地未同步变更」三选一弹窗；备份导出采用失败关闭策略（IndexedDB 读取失败、无快照孤儿队列或未完成草稿均阻止假成功导出并保留本机数据），导出退出须先下载再由用户勾选确认已保存，且所有退出模式在跨标签锁内复核本机快照未变动后才清理（防止其他标签页新增草稿/实战被误删）；服务端 `POST /api/auth/sign-out` 同步校验 `X-TT-Expected-Account`，确保跨标签切号与离线延迟注销绝不误注销新账号。
- **会话过期、跨标签换号与在途响应隔离（第 5 批）**：
  - 仅在 `localStorage` 保存非敏感会话到期时间 `sessionExpiresAt`（严禁写令牌）；离线重开或运行期间超过 `sessionExpiresAt` 即自动锁定离线缓存并保留原账号待传队列至原账号重登；检测到会话过期或跨标签切号时立即销毁旧账号存储并中止/丢弃在途 HTTP 响应，原账号待传队列标为 `auth_paused` 并严格绑定原 `accountId`。
  - 实战补传在发出请求前原子冻结队列项（`submittedOnce`）并在确认时采用指纹比对删除（CAS），防止补传期间或应答丢失后跨标签静默编辑队列被旧回执或服务端 `round.id` 去重吞掉修改。
- **源套路已删恢复路径（第 5 批）**：
  - 远端源套路已删除（`404 ROUTINE_NOT_FOUND`）时保留待传实战与源套路快照，提供原子幂等「恢复并另存为新套路」（确定性 `importId`）、v1–v7 JSON 导出备份与显式放弃路径，不丢数据。

- **30 天回收站、注销前完整导出与 7 天冷静期保护（第 6 批）**：
  - 删除云端套路前在确认弹窗中明确说明将移入 30 天回收站（不影响游客模式、GitHub Pages 与 ChatGPT Site 的永久删除提示），删除后移入 30 天回收站并提示可随时在「账号 → 30 天回收站」中一键恢复、双版本校验彻底删除或清空；恢复后同步更新本机离线缓存与套路笔记本。若目标套路在本机仍存在待补传、失败、待重登或源删待处理的实战复盘队列项，本地删除前会先等待在途同步并明确拦截提示先完成同步或处理，避免重复服务端 `409`、遗留孤儿队列或误丢复盘数据，同时保留云端并发双版本冲突保护。
  - 在「账号 → 导出全部数据 / 注销账号」中支持一键下载完整账号 JSON（含在用套路、回收站、实战记录、接法偏好与已同步的个人默认）及标准 v1–v7 套路库备份；发起注销须重新验证当前密码并确认账号标识（有已验证邮箱时填邮箱，否则填用户名，旧账号无用户名时回退到原邮箱）（已启用 TOTP 管理员同时校验动态码），进入 7 天冷静期后顶部常驻醒目冷静期提示条并支持随时一键撤销注销。
  - 全部回收站与注销接口受 `X-TT-Expected-Account` 跨账号防误写、句柄 `dispose()` 在途请求中止及离线操作保护约束（密码重验 401 不误触发切号退出，离线态拒绝误操作并保留本机缓存）；仅在服务端确认匹配当前注销主体且未过时异步响应时清理对应账号本机缓存与草稿，无法确认或跨标签他号注销时安全锁定保留原账号待传实战与草稿。

- **私有管理页与防缓存/隐私红线（第 7 批）**：
  - 独立站 `/admin` 路由按需懒加载私有管理页（`web/src/admin-page.jsx` + `web/src/admin-client.mjs`），普通用户工作台零暴露入口；构建产物中 `admin-page` 分包被排除出 `sw.js` 预缓存清单，Service Worker 与 PWA 注册均严格绕过 `/admin*`，预览/开发服务对 `/admin*` 强制返回 `Cache-Control: private, no-store, no-cache, must-revalidate`、`X-Robots-Tag: noindex, nofollow, noarchive`、`X-Frame-Options: DENY` 与 `Referrer-Policy: no-referrer`。
  - 严格门禁状态机：游客登录门禁 → 非管理员 `403` 拒绝屏 → 首次管理员 TOTP 绑定与恢复码确认 → 已启用管理员 TOTP/恢复码短会话校验 → 管理台（概览与性能/备份/真实邮件日/月额度、账号状态与邮箱状态分离的分页列表及双筛选、邀请码分页列表、注册三模式开关）；启停账号后若安全邮件发送失败仍正常完成并刷新列表与展示脱敏提示；所有管理数据仅驻留内存，不写入 `localStorage` / `sessionStorage` / `IndexedDB`；隐藏标签或离页时立即锁屏清敏（含一次性邀请码明文）并中止/丢弃过时异步响应，返回/聚焦后强制重新校验父会话与 TOTP 短会话（TOTP 绑定与输入阶段允许同管理员切换至验证器应用后继续，若期间登出或切号则立即清敏）。
  - 严格执行隐私红线：页面与接口不展示私人套路/笔记/复盘正文，账号列表不展示逐人套路或复盘统计、脱敏展示邮箱、无代登功能、零第三方追踪脚本，390×844 窄屏与 1280×800 桌面端零横向溢出。
- **第 8 批失败备份显性呈现与本地 Caddy 同源联测（已合并，#47）**：
  - 当旧成功热备 `.sqlite` 文件仍在备份目录、但最近一次热备失败时，`/admin` 概览卡片明确以危险徽章显示「备份失败」、失败原因、最近尝试时间及单独标注的「旧成功文件」，绝不显示「已检测到热备」或「已校验」。
  - 新增 `web/test/batch8-ops-e2e.test.mjs` 与 `web/test/browser-batch8-caddy-walkthrough.mjs`，通过本地 Caddy（`deploy/caddy/Caddyfile.local`）托管 `web/dist/` 并同源反代 `/api/*`，在真实无头 Chrome 中验证模拟登录（含 `Origin` 与 `HttpOnly` `Cookie` 往返）、云端套路刷新持久及备份目录真实 `chmod 0500` 后经独立状态路径在 `/admin` 明确显示「备份失败」。
- **B 批用户名注册、开放注册联动、选填邮箱与视觉统一**：
  - 注册页通过 `GET /api/auth/registration-policy`（`no-store`，含切页/重获焦点刷新与过时请求丢弃，服务端始终最终裁决）实时联动三种策略：开放模式隐藏邀请码、邀请模式必填邀请码、关闭或暂时无法确认模式时暂停注册并提示重试，登录与找回密码始终可用。注册表单按「用户名 → 密码 → 确认密码 → （邀请模式下）邀请码 → 电子邮箱（选填） → 注册并登录」顺序排布，前后端共用 `lib/auth/username.mjs` 即时校验；无邮箱或选填邮箱注册后均自动登录并立即可用云端同步，无邮箱时在注册页、登录框与账号设置明确提示无法通过邮件自助找回密码。
  - 登录支持「用户名或邮箱 + 密码」（含 `/admin` 管理员登录门禁）并在登录框内提供直达「忘记密码？前往找回密码」入口；所有过期/锁定分支均完整保留用户名用于可靠回显与无邮箱重登预填；重要错误横幅不自动消失且支持手动关闭，带邮箱注册但验证邮件发送失败时以按账号隔离的顶部可关闭持久提示条呈现（跨迁入完成仍可见、不遮挡底栏、切号/退出不串号）；密码与确认密码各自提供独立显隐切换及即时不一致提示，统一表单边框、间距、圆角、状态、焦点与禁用样式，主要触控尽量达到 44px 并优化手机自动填充与软键盘提交；Better Auth 错误码与限流等待时长统一映射为中文提示。
  - 账号设置支持旧邮箱账号一次性补填固定用户名、修改独立昵称、绑定/重发/换绑验证邮箱（补绑发信失败时保留待验证地址并同步刷新界面允许重发或修改，受 `X-TT-Expected-Account` 会话隔离保护）、修改密码以及无邮箱账号按用户名确认发起注销；验证链接落地按 `session=established|active|different-account` 与 `EMAIL_CHANGE_CONFLICT` 给出清晰提示。
- **第 9 批邮件链接直达与版本化静态构建**：
  - 独立站落地页（`web/src/web-app.jsx`）在保留 `/?resetToken=...` 自动打开重置密码弹窗并清理 URL 历史的基础上，补齐 `authAction=verify-email|change-email-confirmed|change-email` 成功/失败反馈处理，确保验证、重发、密码重置与两步换绑邮件链接在手机与桌面浏览器点击后直接可用。
  - `web/build.mjs` 支持 `--out-dir` / `APP_VERSION` / `GIT_SHA` 版本化构建并输出非敏感 `build-meta.json`（不进入 `sw.js` 预缓存，Caddy/预览按 `no-cache` 返回），配合 `deploy/scripts/switch-web-release.sh` 实现 `/srv/tt-tactics/web` 原子切换与快速回滚。

## 本地开发、构建与测试

在仓库根目录执行（仅限本机回环联调，不触碰 GitHub Pages `docs/` 或 ChatGPT Site）：

```sh
# 运行前端与全栈集成测试（首次先在根目录执行 npm ci 和 npm --prefix server ci）
npm run test:web

# 构建独立站静态产物（输出到 web/dist/，已忽略不入库）
npm run build:web

# 按需运行浏览器演练（注册、个人默认、离线重开、回收站、管理页和 Caddy 同源）
node web/test/browser-auth-b-walkthrough.mjs
node web/test/browser-player-c-walkthrough.mjs
node web/test/browser-offline-reopen.mjs
node web/test/browser-batch6-walkthrough.mjs
node web/test/browser-batch7-admin-walkthrough.mjs
CADDY_BIN=/path/to/caddy node web/test/browser-batch8-caddy-walkthrough.mjs

# 本机回环开发模式（默认 http://127.0.0.1:18797，同源反代 /api 到 http://127.0.0.1:3001）
npm run dev:web

# 本机回环静态预览（服务 web/dist/ 并同源反代 /api，便于验证 PWA Service Worker 与 /admin 响应头）
npm run preview:web
```

联调本地后端时，请将后端 `APP_ORIGIN` 设为前端访问的回环源（如 `http://127.0.0.1:18797` 或 `http://127.0.0.1:18798`）以确保同源校验与会话 Cookie 生效。

## 发布边界

- 正式域名、自动 HTTPS、真实发信/异地备份/告警服务与生产部署须按 [../deploy/RELEASE-CHECKLIST.md](../deploy/RELEASE-CHECKLIST.md) 另行核验并获维护者明确批准。
