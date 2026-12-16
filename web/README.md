# 独立自托管站前端入口（`web/`）

本目录承载独立自托管站的前端 Vite 入口，直接共享 [app/rally/](../app/rally/) 品牌工作台与 [lib/table-tennis/](../lib/table-tennis/) 物理/技战术引擎，与 GitHub Pages（`pages/`、`docs/`）和 ChatGPT Site（`app/page.tsx`）保持存储与发布隔离。

整体技术方案、八批串行路线图与后端文档见：

- [../BACKEND-PLAN.md](../BACKEND-PLAN.md)
- [../BACKEND-ROADMAP.md](../BACKEND-ROADMAP.md)
- [../server/README.md](../server/README.md)

## 当前范围（第 4 批已合并 + 第 5 批离线缓存与持久补传，待合并）

- **游客本地完整工作流与安全迁入（第 4 批已合并）**：无需登录即可在本地 IndexedDB（`tt-tactics:web:guest:v1`）与游客偏好区完整使用全部核心功能；登录后显式三选一迁入（默认保留本机副本、确定性 `importId` 幂等重试、失败绝不删、清除前核验实时云端完整匹配与快照绑定、跨标签锁与 `X-TT-Expected-Account` 防误写）。
- **真断网重开与按账号隔离离线缓存（第 5 批）**：
  - `web/build.mjs` 将精确构建的静态壳文件（`web-assets/*.js` / `.css`）注入 `web/dist/sw.js` 预缓存清单，保证首次访问后即可真断网重开；Service Worker 仍严格绕过全部 `/api/*`、非 `GET`、跨源与 `no-store` / `private` 响应。
  - 每个已登录账号拥有独立 IndexedDB 数据库（`tt-tactics:web:account:<accountId>:v1`，存放套路缓存、接法偏好缓存与离线实战队列）及独立草稿桶（`web:user:<accountId>`）；仅在 `localStorage` 保存非敏感会话延续元数据（绝不保存令牌或密码），支持真断网重开直接读取当前账号本地缓存。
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

## 本地开发、构建与测试

在仓库根目录执行（仅限本机回环联调，不触碰 GitHub Pages `docs/` 或 ChatGPT Site）：

```sh
# 运行第 4–5 批自动化与全栈集成测试
npm run test:web

# 构建独立站静态产物（输出到 web/dist/，已忽略不入库）
npm run build:web

# 运行真实无头 Chrome 离线重开、排队补传、源删恢复、过期换号隔离与退出清理联测
node web/test/browser-offline-reopen.mjs

# 本机回环开发模式（默认 http://127.0.0.1:18797，同源反代 /api 到 http://127.0.0.1:3001）
npm run dev:web

# 本机回环静态预览（服务 web/dist/ 并同源反代 /api，便于验证 PWA Service Worker）
npm run preview:web
```

联调本地后端时，请将后端 `APP_ORIGIN` 设为前端访问的回环源（如 `http://127.0.0.1:18797` 或 `http://127.0.0.1:18798`）以确保同源校验与会话 Cookie 生效。

## 本批未包含项（留待后续批次）

- 第 6–8 批：30 天回收站、7 天冷静期注销与防复活、私有管理页、Docker/Caddy 编排与真实线上部署。
