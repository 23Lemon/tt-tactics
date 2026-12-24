# 乒乓球发接发技战术分析平台

这个工具帮助球友拆解发球与第三板、接发与第四板，把打得出来的线路存成可回看、可分享的套路。推荐服务于实战预判和训练选择。规则排序是教学判断，尚无实战频率或得分率标定。

新对话接手时，从本文件了解产品和代码入口，再读 [AGENTS.md](AGENTS.md) 的开发规则。涉及模型依据时查 [docs/model-and-design.md](docs/model-and-design.md)，涉及独立自托管后端技术方案、批次路线图与部署环境时查 [BACKEND-PLAN.md](BACKEND-PLAN.md)、[BACKEND-ROADMAP.md](BACKEND-ROADMAP.md) 与 [DEPLOYMENT.md](DEPLOYMENT.md)，涉及实际行为时以当前源码和对应入口为准。

## 产品流程

线路完成且落点已确认后，编辑工作台与「套路笔记本 → 套路」的球台默认保持 2D，不依赖 3D 导出校验（导出失败时安全兜底并保留 2D）。在笔记本详情页可直接播放所选线路，点下方逐板列表定位触球，无需编辑。切到「实战」后播放器卸载，保留原有 2D 对照并标明当前板的计划、实战落点区。未记录实际落点时不使用计划值代填。点「3D 演示」才加载 [PingGo](https://pinggo.willer.tech/tts/lab/) 播放器；切换线路或套路时自动退回 2D 并释放播放器，不会自动向外部发送新线路。工作台顶部逐板按钮也可以定位触球，「放大微调」可在站内调整参数和复验。收起保留当前播放位置，切回 2D 释放播放器，不改原计划；加载报错、超时或重试期间仍可随时退出放大或返回 2D。「完整实验室」在新标签打开，嵌入失败时也可使用。

内嵌播放器通过 postMessage 获取当前线路，双方检查来源、窗口及协议版本。新标签使用 URL 片段，复制网址会复制线路。两种方式都沿用单条分享格式，保留手别、胶面、技术和落点，省略个人叫法、原名称、笔记、其他线路和实战记录。

- **我发球（`serve`）**。我发球 → 对手接发 → 我的第三板。对手接发建议用于提前预判。
- **我接发（`receive`）**。对手发球 → 我接发 → 对手第三板 → 我的第四板。
- 顶栏为单行结构：左侧品牌图标（`柠的套路`，使用相对路径 `./icon-v4.svg`，三端网页标题、安装名称/短名与邀请分享文案均统一为「柠的套路」并保留功能描述；独立站同时提供 180×180 `apple-touch-icon`、192/512 PNG 与独立安全区 512 maskable 图标）与 `[我发球 | 我接发]` 分段切换，右侧常驻「套路笔记本」与「⋯」更多菜单（收纳新手教程、示例套路、推荐开局、球路详情、双方设置、新建套路、关于推荐，以及与笔记本内同步的无障碍开关「默认进入套路笔记本」，首页选边时隐藏当前不可用项）。双方持拍手与胶面作为球台左上/右上角的可点标签，点击打开「双方设置」。「关于推荐」仅保留模型原理、实战考量与不代表实战胜率三段核心说明。
- 新建时从完整球台选发球方：左半台「我发球 · 练发球和第三板」进入一三板，右半台「我接发 · 练接发和第四板」进入二四板。球台下方提供五步「新手教程」（短标签依次为「选模式 / 定装备 / 选发球 / 选后续 / 存笔记」）与「示例套路」，编辑中也可从更多菜单打开。示例按当前双方配置生成并校验完整线路，可试改、切换或主动另存，退出或保存后返回原来的选边页或草稿。Site 登录续存示例时也与账号草稿隔离。无已存记录时提供两套示例快捷入口，有记录时展示最近套路快捷入口（可直达详情或记实战）。各入口分别在当前浏览器保留两种模式的未保存草稿，重开时继续最近编辑的一份。「默认进入套路笔记本」默认关闭，说明为「下次打开网站时生效」，仅在当前设备按入口、游客与各账号隔离持久化、不上云且存储不可用时安全降级；开启后普通启动直达笔记本（空状态可直接新建），关闭笔记本回到原有草稿或选边且不反复弹出，切换不立即跳转，优先让位于分享/认证链接、登录续接、迁移及冲突等流程。推荐线路可先预览，再决定是否替换当前草稿。完成当前线路后可逐板续加，双方交替击球，每条线路最多八板；手机底部实色操作栏在有操作时显示，提供推进、预览确认或取消、加一板与「保存套路（N 条线路）」。
- 工作台采用非覆盖共用布局：手机端（`< 900px`）为「完整球台在上 + 满宽当前板面板在下」上下结构，顶部显示单行板次进度条与线路切换条；台内外等比例绘制，工作台用箭头标出超出视野的延伸方向，球路详情按轨迹扩展视野，落点与区名自动避让，并在下滑长列表时按需吸顶、展开「发球设置」时缩小球台并保留吸顶，唤起软键盘时释放吸顶。桌面宽屏（`≥ 900px`，主体宽至 1200px）为左大球台（约 59%）与右当前板面板（约 41%）两栏并排，全轨迹与落点零遮挡。
- 「对手常用解法」用于「我发球」模式的第二板自动建议（第 2 板标题栏提供快捷入口）。选项按对手正反手的实际胶面显示，默认全选，可一键清空或恢复全选。手动筛选后，所选手法先按实际来球与胶面校验，再求解落点。保存有同场景的第二板计数时，已记录次数影响预判排序。
- 新草稿默认空白。我方沿用个人默认持拍手和胶皮，未设置时为右手双反。对手单独设置，新草稿为右手双反。我方始终在左，对手始终在右，正反手区和侧旋随持拍手换向。
- 「双方设置」里的手别与胶皮调整仅影响当前套路。「保存为我的默认设置」把我方配置用于后续空白套路。独立站也可在「账号 → 我的球员设置」保存。已有草稿和已存套路保留原配置。推荐和球路计算使用本板实际击球面，直拍正面推挡使用正面胶皮。反手发球可在发球设置里指定触球面。
- 发球按手法、旋转、落点渐进选择。顺旋、逆旋、勾手、反手按目录提供合法组合。右手顺旋为左侧旋系，逆旋、勾手、反手的侧旋分支为右侧旋系，左手镜像。「转不转」可选下旋和不转，「奔球」可选上旋和不转。反手也可选纯下旋。
- 每半台有正手、中间、反手与长、短组成的六个落点区，可在区内连续点选和用方向键微调。长短落点区描述首落点，二跳另判。贴网落点碰网或求解未命中时会提示往端线方向移。单线路微调上游落点时，若下游板次仍通过物理与适用性校验则保留可行后续板，出现冲突时停在第一处、标明方向（「前往调整第 N 板」／「返回检查第 N 板」）并支持撤销。二跳刚过底线且球较低时，会提示「底线临界」并提醒缩短引拍。
- 「发球设置」在折叠时注明已改动的横向站位、触球点距离和球速，展开可调整这三项和旋转强度（手机端调节时可同时观察球台）。侧身位到靠反手侧约四分之一台为止，往中间调整最远约到四分之三台。触球点水平距离从球心量到端线，界面默认端线后 10 cm，可调 5–25 cm。横向站位和触球点滑轨分别标出侧身位、10 cm 的默认刻度。靠近刻度松手会吸附，支持振动的浏览器提供一次触感反馈。停住约半秒再松手可保留相邻值，键盘调节不吸附。
- 每次聚焦一板，面板内以「来球」与「本板」分行展示，避免混淆两次二跳。推荐列表采用无框分隔线极简行，首屏展示至多三个建议。第一行显示技术名，第二行显示落点、发力/借力/控制和优先考虑/优先预判、并列可选、有条件等信息。实战计数保留分母，可展开查看相同发球、持拍手和胶皮下的统计范围与落点核对情况。完整的四段式推荐理由（这板怎么打、落到哪里、这样打的理由、下一板防什么）收在「为什么推荐」或「打法说明」按需展开。修改前板导致后续板清空时显示板次并提供撤销。更多建议和自选技术按需展开（当前在「我接发」第二板且默认建议 ≤ 3 项时，「更多建议」会触发全目录扩展求解；其余板次或超过 3 项时仅展开剩余默认候选）。自选技术将「借力衔接」「借力防守」「上旋拉撕 · 发力」「主动反击 · 发力」分组展示，支持按别名与执行变化搜索（如轻挂、抢冲、快撕、快拨、侧兜、草莓拧），可查询适用性、四类胶面不适用原因和填写个人叫法；两面异胶时可在自选技术中勾选「倒板用另一面胶皮」。
- 工作台以浅色细实线表示前序球路，金色粗实线与实心编号表示当前板，预览用金色粗长虚线，落台后的延伸用细短虚线。分区线只在目标半台辅助选点，调站位时隐藏。编辑时保留当前板和前两板，总览保留全程。实战对照沿用计划与实际图例。
- 选好发球落点后，「球路详情」在球台下方随球台吸顶，更多菜单也保留入口。手动选好有效发球落点时，浏览器本地只提示一次，不写入套路。详情跟随当前线路或预览，逐板回看不改变编辑板次。可回放截至该板的球路，查看二跳、出台方向、落地点距离和球底过网余量。能模拟有效差异时直接显示「按来球调整拍形」和「不补偿侧旋／当不转球接」对比。「推荐开局」从实际可行的发球与后续回合生成线路，避开已有组合，默认从末板回看。
- 最后一板按同一来球分开显示已选线路与候选技术。第一条起，点候选技术只预览，可在球台微调，底部「＋加入此线路」确认，「取消预览」保留原稿。点已选行切换编辑，通过行尾「⋯」移除并支持撤销；同来球多方案可在末板列表与顶部多线路导航中调整个人偏好顺序（末板列表仅在其可见同板数方案子集内交换位置，不意外移动夹心长线；顶部导航在整组同来球方案内排序，删除其他线路时保留当前未完成的续板状态并支持撤销）。自选技术修改已有动作的叫法或胶面时预览后点「应用修改」。多线路导航按来球分组展示：「我发球」按对手接发分组并列出我的第三板方案及后续变化，「我接发」按我方接发与对手第三板分组并列出我的第四板方案；动态计数区分来球/接发种类、主应对方案数与含续板变化的总线路数（如「对手 3 种接发，共 7 种第三板方案」或「含后续变化共 N 条线路」），不把第四/五板续板重复计入第三板方案数。套路名称（概括全套路且保护用户自定义名称）与当前查看线路解耦显示。
- 套路笔记本在手机端全屏展开，目录与详情均优先展示用户自定义套路名称（发球组合作副标题）。目录按在用／想练收纳，支持分类、模式筛选、搜索、导入/导出。详情可直接修改名称、状态与笔记，另提供编辑线路、分享与套路卡片，「删除套路」收纳进「更多」（保留二次确认）。直接新建并保存后返回选边并在提示条提供「查看套路／记一次实战」直达入口；从笔记本进入创建或编辑时保存后返回笔记本。
- 两种模式都可从倒数第二板或来球分支点另建线路，保留此前各板以及原线路的板数。同一条套路最多保存 24 条线路（单条线路最多 8 板），「核验线路」打开指定线路并重算球路。
- 笔记本的「实战」页采用一屏双层设计：首屏顶部提供零滚屏「局后极简快记」，支持「记一句」（输入小结直接保存）与「免键盘点选」（预填当前分支动作、允许改选实际动作，一键点定性标签保存；未确认预填与定性评价绝不计入实际次数或对手预判）。同屏下方为「详细记录」，支持逐板主观估率滑块（未评显示虚线空心滑钮与快捷档位，对手回球率使用中性色标，末板后对手回球率仅保留单一输入位置）、实测落点、第二跳与精确次数记录。严格区分实际次数与主观估计、本线路与全套路累计。开始填写后锁定这次实战的原计划，另一处编辑套路时仍按原计划保存。
- 「套路卡片」优先使用自定义名称，缺省时以发球摘要命名。卡片、套路详情、实战与单条导入预览显示非默认胶面。PNG 默认不含逐板估计，勾选后才附上该线路最近一次估计，切换线路后需重新勾选。多线路套路可选择一条导出为 PNG。
- 实战页与套路页均展示「每 100 球（主观估计）」（球数适度取整，若区间仍为 0–100 显示「暂不能估计得分」并列出已有单板记录）。完整评分后并列展示两项客观训练重点参考：① 直接丢分最多的板次，② 该板提高 5 个百分点每百球约多赢几球及达到每百球赢一半所需上台率，把训练选择留给球友。「看得分怎么来」默认折叠，展开可查看逐板树状拆解与复制评估。
- 实战页顶部可跳到实战记录。点击有球路的记录日期直接回看并定位到球台开头，「明细」可查看统计和编辑小结。套路页的「查看这次实战」打开对应估计的原始记录。Pages 版明确提示套路保存在当前浏览器本地并支持 JSON 备份；ChatGPT Site 匿名态提示暂存本机与登录同步边界。

## 仓库与线上版本

| 版本 | 用户入口与数据 | 真正使用的代码入口 |
| --- | --- | --- |
| GitHub Pages | [静态版](https://23lemon.github.io/tt-tactics/)。无需账号。套路存 IndexedDB，按站点路径命名；对手偏好和个人默认存 localStorage。跨浏览器或设备搬迁套路可导出、导入 JSON。 | [pages/main.jsx](pages/main.jsx) → [app/rally/rally-workbench.jsx](app/rally/rally-workbench.jsx)。GitHub `main /docs` 发布。 |
| ChatGPT Site | [账号同步版](https://tt-serve-receive-lab.lemonade23.chatgpt.site)。匿名可分析；登录后套路、对手偏好和个人默认按账号进 D1。匿名数据保存在本机，个人默认与账号设置分别保留。访客从保存窗口登录，返回同一标签页后可继续保存。同模式已有账号草稿时，由用户选择保留账号草稿或采用访客线路。 | [app/page.tsx](app/page.tsx) → [app/site-workbench.jsx](app/site-workbench.jsx) → 同一工作台，通过 [Site 存储适配](app/site-routine-storage.mjs) 调用账号 API。项目 ID 为 `appgprj_6af9845eedd481918309c9918898a5e9`。 |
| 独立自托管站 | [独立站](https://lemonlab.me/)已进入邀请内测。游客在本机使用，账号数据通过同源 `/api` 同步。 | [前端入口](web/src/main.jsx) → [工作台与账号界面](web/src/web-app.jsx) → [后端](server/README.md)。[部署规范与上线记录](DEPLOYMENT.md)。 |

[23Lemon/tt-tactics](https://github.com/23Lemon/tt-tactics) 的 `main` 是三端业务源码。三端独立存储，跨站搬迁套路用 JSON。Sites 托管仓库从已审查提交接收源码，保留现有项目的 `.openai/hosting.json`。各端发布版本可能不同，核对时分别记录实际版本。

## 文件地图

| 位置 | 职责 |
| --- | --- |
| [lib/table-tennis/catalog.mjs](lib/table-tennis/catalog.mjs) | 发球分层（手法／转不转组合／奔球意图）、76 项技术 ID 与多维分层元数据（`strokeMeta`、`serveMeta`、`UNVERIFIED_TECHNIQUES`）、分区、左右手坐标、倒板触球面、旧记录兼容、步骤校验与套路去重键。 |
| [lib/table-tennis/rubbers.mjs](lib/table-tennis/rubbers.mjs) | 7 类胶面选项、默认值、物理碰撞参数、胶面字段校验与四级适用性分类（`classifyRubberFit`：适用／通常较难／此预设尚未标定／该拍面不存在）。 |
| [lib/table-tennis/physics.mjs](lib/table-tennis/physics.mjs) · [trajectory.mjs](lib/table-tennis/trajectory.mjs) · [contact-windows.mjs](lib/table-tennis/contact-windows.mjs) · [positioning.mjs](lib/table-tennis/positioning.mjs) · [line-quality.mjs](lib/table-tennis/line-quality.mjs) · [in-play-decision.mjs](lib/table-tennis/in-play-decision.mjs) | 三维飞行（RK2 积分）、球台及胶面碰撞、低位回球撞台/穿台检测、固定拍面碰撞（`simulateWithPaddleMotion`）、轨迹逆解、连续多时刻查询、事件时间表、真实二跳/落地与台外投影区分、双边台角净空、多时段触球窗口与挥拍净空估算（`evaluateContactWindows`、`净空待确认`）、身体到位/持拍肘判侧/三假设比较/四级可达性与两路下一板还原评估（`evaluateStrokePositioning`、`evaluateTwoBranchRecovery`）、同动作多线路质量评估与几何斜直线/浅落点解耦（`evaluateLineQuality`、`compareRoutesForStroke`、`compareHighVsForwardLoop`）、临场线索/共用准备时间线与固定准备两类误差对照（`assessObservableCues`、`filterInPlayOptions`、`evaluatePerturbationRobustness`、`summarizeRiskProfile`）及输入/反求/实际结果溯源。 |
| [lib/table-tennis/tactics.mjs](lib/table-tennis/tactics.mjs) · [recommendation.mjs](lib/table-tennis/recommendation.mjs) · [opponent-prediction.mjs](lib/table-tennis/opponent-prediction.mjs) | `readIncoming` 提取来球状态，`assessStroke` 结合多时段触球窗口、身体到位/还原、平滑下旋起板评估与胶面判断适用性，`optionsFor` 对同技术多条战术候选线路求解并比较物理质量后经 `applyRecommendationPolicy` 输出比赛/训练/仅可行三模式推荐（支持首选/并列/条件/无法判断，附带 `structuredAdvice` 四段式说明与 `decisionTimeline`），`opponent-prediction.mjs` 将公共物理评估与对手预判隔离（`predictOpponentResponses` / `analyzeBoardRole` / `buildTwoByTwoRollout`，分别回答最常见、漏防代价最大与我方推荐），`findIdeas` 推演未保存的套路。 |
| [lib/table-tennis/repertoire.mjs](lib/table-tennis/repertoire.mjs) · [preferences.mjs](lib/table-tennis/preferences.mjs) | 偏好组 ID 和技术映射，浏览器偏好及账号同步协议。 |
| [lib/table-tennis/sharing.mjs](lib/table-tennis/sharing.mjs) | 单条分享（v1–v3）及套路库备份（v1–v7）的 JSON 导入、导出与校验。 |
| [lib/table-tennis/round-review.mjs](lib/table-tennis/round-review.mjs) · [routine-point-estimate.mjs](lib/table-tennis/routine-point-estimate.mjs) · [routine-card.mjs](lib/table-tennis/routine-card.mjs) | 局后复盘校验、实测发球归因核对（`resolveObservedServeAttribution`）、按动作/单组合/方向三维汇总（`summarizeObservationCounts`）、跨对手/换手/换胶迁移检查（`assessReviewTransferability`）、第二板观察索引、逐板胜率树估算与套路分享卡片布局数据。 |
| [app/rally/rally-domain.mjs](app/rally/rally-domain.mjs) | 草稿状态、逐板推进、回退、落点镜像、连续坐标、上游修改的后续失效、分析结果缓存与复盘排序叠加。 |
| [app/rally/rally-workbench.jsx](app/rally/rally-workbench.jsx) · [app/rally/rally.css](app/rally/rally.css) · [app/rally/rally-court.jsx](app/rally/rally-court.jsx) · [app/rally/rally-diagram.jsx](app/rally/rally-diagram.jsx) · [app/routine-controls.jsx](app/routine-controls.jsx) | 逐板视图、半台交互、实时站位预览、球路详情与按双方配色支持 1–8 板的编号摘要，完整球台由两版共用（已移除废弃的 `app/court.jsx`）。 |
| [app/rally/routine-manager.jsx](app/rally/routine-manager.jsx) · [app/rally/notebook-detail.jsx](app/rally/notebook-detail.jsx) · [app/rally/startup-preference.mjs](app/rally/startup-preference.mjs) · [app/rally/default-notebook-switch.jsx](app/rally/default-notebook-switch.jsx) | 共用套路笔记本、实战回看、保存交互，以及仅本机按入口/游客/账号隔离的「默认进入套路笔记本」启动偏好与同步无障碍开关。 |
| [pages/storage.mjs](pages/storage.mjs) · [pages/routine-store.mjs](pages/routine-store.mjs) · [app/site-routine-storage.mjs](app/site-routine-storage.mjs) | Pages 的 IndexedDB 事务和 Site 的账号 HTTP 请求适配。 |
| [app/api/routines/route.ts](app/api/routines/route.ts) · [app/api/preferences/route.ts](app/api/preferences/route.ts) · [app/chatgpt-auth.ts](app/chatgpt-auth.ts) | Site 账号写入、读取、冲突检测和 Sign in with ChatGPT。 |
| [db/schema.ts](db/schema.ts) · [drizzle/](drizzle/) · [worker/index.ts](worker/index.ts) | D1 表与迁移、Worker 请求入口。Site 托管源的 `.openai/hosting.json` 声明 `DB` 绑定和项目 ID。 |
| [pages/build.mjs](pages/build.mjs) · [docs/](docs/) | Pages 构建入口、生成后的静态页面和资源，以及手写的模型说明。 |
| [.githooks/](.githooks/) | 仓库共享的 Git 提交/推送前身份与隐私校验钩子（`pre-commit`、`commit-msg`、`pre-push`）。 |
| [web/](web/) | 独立站前端、游客与账号存储、离线队列及管理页。见[前端联调与测试](web/README.md)。 |
| [server/](server/) | 独立站 API、认证、SQLite 数据与迁移、邮件及备份。见[后端运行与测试](server/README.md)。 |
| [deploy/](deploy/) · [CI 工作流](.github/workflows/independent-site-build.yml) | 容器与 Caddy 配置、热备和发布工具。CI 只构建和验证。见[封闭联测](deploy/CLOSED-VERIFICATION.md)、[本机部署工具](deploy/LOCAL-DEPLOY.md)和[发布与回滚清单](deploy/RELEASE-CHECKLIST.md)。 |
| [BACKEND-PLAN.md](BACKEND-PLAN.md) · [BACKEND-ROADMAP.md](BACKEND-ROADMAP.md) · [DEPLOYMENT.md](DEPLOYMENT.md) | 独立自托管后端长期技术方案、串行实施路线图与验收标准，以及服务器部署与运维规范。 |

## 数据与模型约定

**实战统计。** 逐板次数显示将计入的动作和落点。可以从目录选择实际动作，并另填个人叫法。只填了与计划动作不一致的叫法时，需选择实际动作才能记录该板的次数。实战回看和整库备份保留实际动作 ID。旧记录中能够辨认出动作冲突的计数仍可回看，但不用于接发推荐。推荐按发球条件建立统计索引，同一局的多个备份副本只计一次。

**GitHub Pages 跨标签页编辑。** 编辑过的已存套路与新草稿一样，在同一模式下新建时需要确认覆盖。删除同时检查套路版本和实战记录版本。如果打开确认后另一处补记或修改了实战，请重新打开删除确认。

**坐标和步骤。** `steps[0]` 保存发球手法、旋转、强度、站位、球速、距离和目标区。后续每板保存技术 ID、目标区、可选个人叫法、倒板触球面 `face`（仅异于默认击球面时保存）及多窗口非默认触球时刻 `contactTime`（仅异于默认触球窗口时以 `0.1 ms` 精度保存，读写与模拟均校验动作时段与球台净空，不单独升级分享/备份版本号）。套路标题统一先 `trim()` 再按 60 字上限校验。任一板可存 `point: { lateral, depth }`，以**接球方**为坐标系，`lateral` 正值朝其正手，`depth` 从网（0）向端线（1）。有连续坐标时按坐标派生分区，旧套路无坐标时使用该区的预设落点。模拟轨迹、点击历史和中间结果由界面和引擎计算，每板只储存最终落点。

**兼容。** `distance` 在旧存储及 v1 JSON 中仍为 25–45，缺省为 30。实际水平触球距离使用 `contactSetbackCm` 换算，界面修改再用 `storedServeDistance` 转回。旧的重叠发球族、缺省球速、站位和我方手别由目录兼容。新站位滑条上限为 `.50`，读取旧记录允许到 `.94`。技术和偏好以稳定 ID 保存，改中文名称可保留原 ID。

非反胶配置随发球步骤的可选 `rubbers` 字段保存。双方各击球面缺省为反胶，双反记录沿用原 v1 字段，账号库继续使用步骤 JSON。

多线路套路在 `steps[0].alternatives` 保存其他线路从接发开始的各板，数组顺序即用户自定义的战术优先顺序（仅影响展示与备选排列，不改变物理引擎、技术推荐算法及系统排序规则）。每条线路共享第一板、手别和胶面，板数可不同（单条最多 8 板，每套路最多 24 条线路），分别验证后统一保存。标准板数的多线路分享和备份使用 v2。含续板的单条分享使用 v3。原有定性和次数复盘使用整库备份 v3。含每次实战小结、局数或实测线路的旧备份使用 v4。含逐板估计或当时计划的备份使用 v5。含逐板精确次数的备份使用 v6。含续板套路、相应的实战计划快照、超出模式标准板数的精确次数（如我发球第 4 板、我接发第 5 板及以后）或计划外续板观察的备份使用 v7，仍可读入 v1–v6。每板用一个可选的整数保存估计，0 表示已评为零。实战页使用会话内稳定槽位身份管理未保存的实战草稿与历史回看状态，排序或从首页「记实战」直达时草稿与回看随原线路移动而不丢失不串线。历史复盘与估率通过统一规则（`resolveReviewRouteMatch`）按 `rally.plan` 内容匹配线路；若存在多条同内容重复线路且排序后原下标已移位，则统一标记为「同内容多条线路（归属待确认）」而不猜测归属；旧版 v4 无计划快照记录在多线路套路中保留全套路汇总与可读历史并标记「旧版记录（未锁定线路）」，不误标为确定单线估率。单条分享不含复盘。

**分享与同步。** 单条分享 JSON 形如 `{ format: "tt-tactics/routine", version: 1|2|3, routine: { … } }`（标准单线路用 v1、多线路用 v2、含续板用 v3），单条导入上限按 64 KB UTF-8 字节数（`65,536` 字节）校验，包含名称、模式、双方手别、状态、分类、笔记和完整步骤。默认分享省略笔记内容，用户可主动勾选。导入生成独立套路，分享不携带账号、记录 ID 或 revision。Site 的 D1 套路表和偏好表按服务器确认的 ChatGPT 用户 ID 隔离，写操作用 revision 处理跨设备并发。账号尚未设置对手偏好时可一次性导入该浏览器的旧接法偏好。个人默认在浏览器和账号间分别保留，既有套路格式保持兼容。Site D1 在发布此功能前应用增量迁移 `0005_player_profile_defaults.sql`，保留已有接法偏好和 revision。

**全量备份。** 三端的「导出备份」按内容选择 v1–v7，下载 `{ format: "tt-tactics/routine-library", version, routines: […] }`，包含所有模式、分类、笔记及已有复盘。「导入套路」校验后在相应存储中事务追加新记录。「导入套路」支持选择文件或粘贴 JSON，自动识别单条套路与整库备份。再次导入同一份文件会再次追加。

**现行推荐链路与已知局限。** 当前引擎先求实际飞行和落台，区分首落点与二跳台内、侧边出台、底线出台，再由 `readIncoming`、`assessStroke`、`optionsFor` 依次提取来球状态、筛查适用性、模拟回球并排序；「正确处理」的真实轨迹用于后续板次，误读旋转的对比供分析查看。现行开发分支（相对 `739d2cf` 基线完成 R01–R09 并经 R10 独立验收核验）存在以下边界与已知局限：

- **多时段触球已覆盖反胶与颗粒/防弧路径**：`contact-windows.mjs` 与 `tactics.mjs` 已在反胶（`inverted`）与非反胶（正胶/生胶/长胶/防弧）路径统一接入 `hasEarlyInTableWindow`，对同一来球分别评估台上（`inTable`）、临界台边（`edge`）与台外（`offTable`）窗口，并把选定 `contactTime` 透传到 `simulateReturn` 与后续板次，消除了半出台临界点 0 建议死区与台上早接遗漏；台边紧净空（含正手贴侧边低点与近网小三角早侧出完整拉球）统一标为有条件项并提示净空待确认或快速上步，目前仍基于近似三维几何包络，尚未经真人动作捕捉标定。
- **身体到位、击球侧与还原评估已接入规则引擎**：`positioning.mjs` 已分离上一板触球点、身体中线、持拍肘、脚位、移动方向与拍路，支持中路按预计触球相对身体与持拍肘判断正手舒适区、追身顶肘与反手区，未知球员时自动比较「已提前到位／正常准备／正在赶球」三种假设并输出四级可达性（`reachable`/`conditional`/`missed`/`insufficientInfo`）而不硬禁合法球路，区分常规近台双反与退台/削攻打法，并提供两路下一板覆盖推演（`evaluateTwoBranchRecovery`）。工作台界面尚未开放可选站位/退台/打法追问控件；全部人体尺寸与移动包络常数均为未标定近似值（见 `POSITIONING_PROVENANCE`）。
- **同动作多线路质量比较与落点-二跳解耦已接入**：`line-quality.mjs` 与 `optionsFor` 已移除「首个合规落点即停搜」，在展示前对同技术的 3–4 条战术落区比较过网余量、边线余量、出拍/到达/反求拍速、旋转、对手反弹高度与冒高风险及己方还原（例如减力挡会自动避开 65 cm 严重冒高短球而改选低平短区，同时保留单技术单入口不占满首屏），并解耦首落点分区与二跳台内/出台（允许浅落点拉球随后出台，摆短未留台仍如实提示）。冒高与对手上手舒适度分档为教学启发式，尚未合成标定总分，工作台界面尚未直接展开 `alternativeRoutes` 对比表。
- **临场线索、共用准备与固定准备容错已接入**：`in-play-decision.mjs` 已区分完整回放与临场决策时点（`assessObservableCues` / `filterInPlayOptions`），为每项候选输出启动截止时点、共用准备分组（如正手上步台内 vs 正手让位引拍 vs 跨台反手拧）与最晚改选窗，已错过启动时点的选项自动归入复盘提醒；并提供「每球重解理想上限 vs 固定准备有限微调（不重求完整拍形、不瞬移身体）」两类刚体碰撞压力对照（`evaluatePerturbationRobustness`），未给未标定扰动编造真人概率。重计算容错对照当前作为离线/按需接口提供，工作台界面尚未直接渲染临场时间线。
- **比赛/训练推荐与平滑下旋拉球逻辑已接入并收口排序器**：`recommendation.mjs` 已移除反胶正反手拉下旋、侧身拉下旋（`pivotHigh`/`pivotRush` 双项进入评估）及正胶正手起下旋的 `apex.height < 0.17 m` 单一阈值硬切换（消除案例 I 毫米级跳变与案例 J 100% 锁死高吊），改按实际触球高度、上下/侧旋分量、来速与身前支撑、挥拍净空及对手守位平滑评估高吊/加转/前冲/轻挂/抢冲，支持 `preferred`/`tied`/`conditional`/`undetermined` 四态与 `feasibleOnly`/`match`/`training` 三模式；`nonRedundantDimensions` 6 维指标与同侧拉球偏好已整合为严格传递的排序键（消除中路非传递比较环），非首位并列项保留 `tied` 标记，建议卡片传入实际模拟回球结果以显示真实二跳状态，强侧上旋半出台正手推提示侧旋拍形补偿，并在手动改落点与续板中共用 `getShotExplanation` 同步四段式说明。全部优先次序均标为教学暂定（`provisionalUnvalidated`），尚未经真人或教练实战校准。
- **对手预判与局后复盘归因解耦已接入**：`opponent-prediction.mjs` 与 `round-review.mjs` 已隔离公共物理判断、我方比赛/训练推荐与对手专属预判，沿「我发球（1–3 板）」和「我接发（1–4 板）」按行动者分开输出「对手最常做什么（无样本为 `null`，不捏造，改给主要备战方向与高威胁变化）」「漏防哪一路代价最大（按我方仓促下一板反应/移动/稳解评估）」「我方应该怎么接」；修复了取消不适用「对手常用解法」分组时意外展开偏门技术的副作用；复盘观察按实测发球坐标/二跳核对归因（发偏不强化原计划，旧的仅计划记录保留并注明），并分开报告动作合计、单组合与方向合计原始次数与分母，以及跨对手/换发球方/换手/换胶迁移检查；支持 `2×2` 连续备战分支推演并兼容现有笔记、多线路、分享与复盘。目前数据模型仍未新增独立对手 ID 字段（仅可用 `category` 分类区分，无分类筛选时明确提示按全局同开局汇总），工作台界面尚未直接渲染漏防代价排行面板或 `2×2` 一键分支树。
- **发球镜像精度、计算耗时与移动端窄屏收口**：`physics.mjs` 中 `aim()` 与缺失哨兵已按持拍手符号对称处理（918 组双右手 vs 双左手发球预设镜像漂移已清零）；`freeFlight` 改为无临时数组分配的标量 RK2 并叠加 `simulateReturn` 弱引用缓存与条件候选中止策略（冷态四板接发链路降至 ~21 ms，`scenario-audit.mjs` 回到 ~20–24 s）；`app/rally/rally.css` 已补齐 390 px 窄屏编辑态防横向溢出约束。

**模型边界。** 模型包含重力、阻力、Magnus 项（RK2 中点积分，默认 `dt = 0.005 s` 下高速长球相对 `0.0005 s` 参考步长误差 `< 0.1 mm`）和带摩擦碰撞，为推荐提供球路和触球依据。飞行与回球计算区分为真实碰撞（触拍、发球首跳、接方首跳、实际二跳、球网碰撞、台边/台底/本方台面撞击、落地）与台外假想投影（`tablePlaneCrossing`），并沿时间提供球心越线、40 mm 球体离台净空、台角双边距离及多时刻查询（`sampleBallAt` / `sampleBallTimes` / `contactAt`），同时保留用户指定值、反求值与实际结果的区别（`provenance`）。纯竖直轴侧旋不产生台面侧踢，带纵轴滚转分量时台面碰撞可产生真实侧跳。点选落点时，用连续的实际纵深、站位和球速求解球路。跨过接球半台的长短分界会更新分区名称，己方第一跳连续移动。常规快长球先落在己方端线附近，再低弧线过网。胶皮使用按类别设定的有效摩擦、回弹、保留来旋和速度参数；台面碰撞与空气阻力/Magnus 系数暂维持原值，未以单一落球实验外推全部斜碰撞。触球时间和技术阈值按教学用途设定。求解器找不到符合条件的线路时，可调整落点或技术。研究出处和参数的适用范围可参见[模型说明](docs/model-and-design.md)。

## 本地开发和发布

先执行 `git fetch origin main`，从最新 `origin/main` 新建工作分支。每次 PR 获准并合入后，按 [AGENTS.md 的原目录同步步骤](AGENTS.md#每次-pr-合并后同步原目录)更新本机 `main`。两台电脑接力同一任务时，检出 GitHub 上同一个工作分支。首次克隆或换机开发时，启用仓库身份校验钩子并按 [AGENTS.md](AGENTS.md) 配置 GitHub noreply 提交身份：

```sh
git config --local core.hooksPath .githooks
git config --local user.useConfigOnly true
```

Node.js **22.13 或以上**。在 GitHub checkout 运行以下命令，Pages 默认预览地址为 `http://127.0.0.1:18796`，可通过 `npm run dev:pages -- --port 5174` 改端口。

```sh
npm ci
npm run dev:pages
```

按改动范围检查：

```sh
npm test
# Pages 用户端改动时生成发布文件
npm run build:pages
# 大幅改变物理或推荐的适用性时可扩大检查
node lib/table-tennis/scenario-audit.mjs
```

**Pages 发布。** `npm run build:pages` 更新 `docs/index.html`、`docs/pages-assets/` 等产物。源码和 Pages 构建产物经同一个 PR 合入 `main`。Pages 继续从 `main /docs` 发布，构建采用相对路径以保留 `/tt-tactics/` 前缀。发布后记录 GitHub 部署对应的提交 SHA。

**Site 发布。** 用 Sites 工具打开现有项目的干净托管 checkout。在 GitHub checkout 更新远端的 `main`，把同一个已合入的完整 SHA 传给准备脚本：

```sh
git fetch origin main
node scripts/prepare-site-release.mjs <完整-GitHub-SHA> <现有-Sites-checkout-路径>
```

脚本从该提交选取 Worker 和共用源码，保留托管配置，并写入 `.openai/tt-tactics-release.json`。脚本发现托管源码有未经审查的改动会停止。首次发布使用第 44 版的托管源码作为迁移基线。核对生成的差异后，在 Sites checkout 用锁定依赖安装、运行 `npm test`，按 Sites 的现有构建、保存和发布流程更新同一项目。准备脚本只改本地 checkout。给未合并提交做隔离验证时，可对测试副本传 `--preview`，然后用 `npm run dev` 或 `npm run build` 检查。D1 预览初始化见 [README](README.md#local-d1-migrations)。

**独立站开发与发布。** 仓库根目录和 `server/` 各有锁文件。根目录执行 `npm ci` 后执行 `npm --prefix server ci`。前端用 `npm run dev:web`，测试用 `npm run test:web` 和 `npm --prefix server test`，静态构建用 `npm run build:web`。联调见[前端说明](web/README.md)和[后端说明](server/README.md)。独立站生产发布须另行授权，按[部署规范](DEPLOYMENT.md)执行。

**按入口验收。** 共同工作台或规则变更检查三端，按获批范围分别发布。Pages 与 Site 同批发布时核对部署 SHA 和托管源码标记，记录 Site 版本。回退 Site 时使用上一已验证版本，并核对数据库兼容性。独立站单独核对前后端版本。纯文档变更走 PR，无需重发应用。

## 后续方向

- **界面信息透出与独立对手档案**：按需在工作台界面透出可选到位/站位追问、临场时间线、多线路质量对比、漏防代价排行与 `2×2` 备战分支；在数据模型层评估新增独立对手 ID 字段以替代仅按 `category` 分类区分。
- **未标定技术与真实世界实验标定**：持续评估 `UNVERIFIED_TECHNIQUES`（挑拉、紧凑起板、扣杀、放高球、中远台救球）与防弧细化的标定需求；基于球馆实测与教练盲评校准碰撞/摩擦系数、挥拍净空包络、业余选手到位速度分布及临界球/高吊前冲的比赛选择边界。
- **发球触球高度与三维扩展（待讨论）**：后续可考虑在「发球设置」开放球心距台面高度，以及站内三维编辑（已可通过 PingGo 播放线路）；现有二维落点、二跳出边和连续轨迹仍是当前工作流。

## 待验证假设（未经真人或教练实测标定）

- 球拍/胶皮碰撞参数、动作触球延迟、净空余量（如当前 6 cm）、身体到位/移动包络参数（`POSITIONING_PROVENANCE`：持拍肘偏置 18 cm、2D 击球舒适带、重叠启动时间 60/150/240 ms、移动速率舒适/上界包络 2.05 / 3.85 m/s）及临场末段微调边界（`IN_PLAY_PROVENANCE`：角度微调上限 3.5°、拍速微调 ±8%、末段微移上限 0.24 m）均为教学近似，不代表真实人体运动学极限或真人失误概率。
- 不同水平业余球友在临界球、高吊与前冲、侧身与还原上的实际可执行率与得分率，以及对手接发习惯分布，均需真人或教练实测检验，程序模拟结果不能冒充比赛胜率。

维护时，如果入口、数据格式、规则或部署方式改变，在同一变更里更新本文件相应小节及 [AGENTS.md](AGENTS.md) 中受影响的规则。
