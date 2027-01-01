# Suco

开源桌面 ADE：NSH（TSX）客户端 + Node.js Agent Host。Host 驱动用户本机已登录的 Codex 与 Antigravity，核心是多模型协作工作流。

> 若仓库根目录存在本地私有文件 `AGENTS.local.md`（已被 `.gitignore` 忽略），动手前先读取。

## 目录

```
apps/agent-host/     Node.js Agent Host（Fastify），tsdown 打包为 dist/host.mjs 与 dist/daemon.mjs
  src/api/             鉴权、HTTP 路由、WebSocket RPC 与订阅、预览桥接
  src/checkpoints/     回合 checkpoint 与撤销（隐藏 git ref）
  src/delegation/      Suco MCP 工具（委派、续接、状态、取消、读取记录、邀请回复）
  src/export/          导出全部对话为 Markdown
  src/files/           `@` 文件索引（git ls-files，非 git 目录有上限地遍历）
  src/git/             概览的 Git 状态与 `.git` 监听、「改动」Tab 的变更与单文件 diff、会话级改动记录（file_touches）
  src/harnesses/       Provider 适配层（Codex、Antigravity）、权限映射、配额与 CLI 版本检测
  src/orchestration/   Orchestrator（命令 → 事件 → 投影 + outbox）、Effect Worker
  src/processes/       子进程管理（独立进程组、孤儿回收）
  src/resources/       资源存储、批注、工作区快照与不可变产物修订（消息只带 ResourceRef）
  src/rules/           规则 tab 列出的 AGENTS.md / GEMINI.md
  src/search/          ⌘K 全局消息搜索（`threads.search`）
  src/sessions/        会话生命周期、跨模型交接（handoff）、旁聊、回滚与分叉、自动标题
  src/storage/         SQLite（node:sqlite）与 schema 迁移
  src/testing/         测试用的 Host 客户端与假适配工具
  src/workspaces/      工作区绑定与 checkout 身份识别
  src/daemon.ts        独立 loopback 守护进程入口（通过 fd 3 接收 bootstrap secret）
  src/host.ts          Host 核心装配与启动恢复
apps/client/         NSH 客户端，入口 App.tsx，配置 nsh.json（含设计变量与图标）
  ext/suco-native/     Rust 原生扩展（nshm）：打开和定位文件、读取进程内存占用
  src/components/      Suco 组件库（基于 nsh/base）
  src/layouts/         应用框架：三栏布局、抽屉
  src/features/        功能界面（会话列表、首页、会话、旁聊、委派、改动、概览、资源、命令面板、设置等）
  src/services/        Host 连接（拉起、鉴权、重连、心跳、续传）与更新流程
  src/stores/          Signals 状态与纯函数投影逻辑
  src/platform/        菜单栏、字体、快捷键、弹窗、编辑器跳转等桌面能力
packages/protocol/   Host ↔ 客户端契约：类型 + zod schema
packages/shared/     两端共用的纯 TS 工具
scripts/             仓库级脚本（dev.ts、package-macos.ts、release-macos.ts、generate-ui-icons.py）
```

## 环境与命令

- Node `^24.11.0 || >=26.0.0`（与 tsdown 一致，不支持 25；打包时内嵌官方签名的 Node 24 二进制），pnpm `12.26`，NSH 锁定 `=0.12.0`（`nsh.json` 写 `=0.12.0`，版本不符时 `nsh` 直接报错；`nsh upgrade` 升级 CLI 本身，`nsh update` 升级依赖的 nshm 与本地 crate）
- `pnpm install`：安装依赖
- `pnpm dev`：启动 NSH 客户端（`nsh run`；改动客户端源码后窗口顶部出现「Update ready」，按 `⌘R` 或点击重新加载）。客户端按正式运行时路径拉起 Host（每次生成新 secret，开发数据在 `.suco-dev/`；正式打包版数据在 `~/.suco/`，隔离验证版在 `~/.suco-verify/`）。改动 Host 或共享包源码时脚本结束当前 Host，客户端按崩溃恢复流程自动拉起（改动 `PROTOCOL_VERSION` 后需按 `⌘R` 重载客户端）；Ctrl-C 或退出客户端时一并停止
- `pnpm check`：依次执行 `lint`、`fmt:check`、`typecheck`、`test`、`build`
- 单项命令：`pnpm lint` / `pnpm fmt`（写入）/ `pnpm fmt:check` / `pnpm typecheck` / `pnpm test` / `pnpm build`
- 客户端类型检查：`nsh check App.tsx`，同时生成 `apps/client/.nsh/`（tsconfig 继承文件，不提交）并编译 `ext/suco-native`（需 Rust 工具链 `cargo`）
- `pnpm package:macos`：构建并签名 `apps/client/.nsh/dist.noindex/Suco.app`（通过 `macos.assets` 内嵌官方 Node 24、`host.mjs`、`host-meta.json` 和 PDF 资源，hardened runtime，Node 仅保留 `allow-jit`）。依赖 Rust 工具链、NSH `macos-linker` 组件（`nsh component add macos-linker`）及 Xcode 26+（NSH 通过 `--icon assets/icons/Suco.icon` 编译 Icon Composer 图标，开发时使用 `nsh.json` 中的 PNG）。
  - 打包期间暂存于 `apps/client/.nsh/host/`，结束时清理。包内路径为 `Contents/Resources/nsh/assets/.nsh/host/`，客户端通过 `asset:/.nsh/host/node` 运行 `asset:/.nsh/host/host.mjs`。开发环境仍使用 PATH 中的 Node。
  - `SUCO_NODE_BIN`：指定内嵌的官方 Node 24 二进制路径（默认检查当前 `process.execPath`）
  - `SUCO_SIGN_ID`：签名身份（默认取钥匙串中首个 `Developer ID Application`，否则 `Apple Development`，`-` 表示 ad hoc）
  - `SUCO_NOTARY_PROFILE`：Apple 公证所用的 `notarytool` 钥匙串 profile，设置后自动提交公证、装订票据并用 `spctl` 校验
  - `SUCO_ZIP=1`：额外生成更新用 zip 归档
  - `SUCO_VERIFY=1`：构建独立 id（`dev.suco.app.verify`）的验证版到 `.nsh/dist-verify.noindex/`，与已安装版本隔离数据与权限
- `pnpm release:macos <release-notes.md>`：为本机架构生成已签名且公证的更新 zip、安装用 DMG、更新清单及发布命令；需通过环境变量提供 `SUCO_NOTARY_PROFILE`（以及可选的 `SUCO_UPDATER_KEY`、`SUCO_NODE_BIN`）
- 性能分析：`nsh run App.tsx --target macos --fps --release` 以及 `--trace`

## 架构与工程决策

- Suco 持续演进。设计功能或调整共享逻辑时，先找同类场景，沿实际链路检查 Provider 适配、Host 编排、协议和客户端各自的职责。判断新增机制的收益、长期成本和不做的后果。
- 现有边界迫使多处重复判断或维护同一事实时，评估能否从共同根因解决。相关路径一起考虑，可独立推进的重构另列。边界明确的小改动直接处理。
- 区分内部处理和用户反馈。按操作意图、影响和恢复方式选择静默、就地提示或打断，避免为假设的异常增加兜底和交互负担。

## 编码约束

- `packages/protocol`、`packages/shared` 会被打进客户端：禁止使用 Node 内置模块和 DOM，不得依赖 `eval` / `new Function`（QuickJS 发布构建禁用二者，zod 自动走 jitless）
- 客户端禁止使用顶层 `await`，入口内使用 `void asyncFn()`
- workspace 包以 TS 源码导出（`exports` 指向 `src/index.ts`），相对导入写 `.ts` 扩展名（Node 直接剥类型运行）
- Host 的 stdout 只输出就绪行（`HostReady`），日志一律写 stderr
- Host 的状态按事务写入，不依赖退出时的清理：应用退出时 NSH 直接 SIGKILL Host
- 投影是事实来源，只能经 Orchestrator 修改：新增写入先加命令和事件（`packages/protocol`），decider 不做 I/O，需要 I/O 的校验放在 RPC 层，副作用走 outbox，Effect Worker 的处理函数必须幂等
- 数据库迁移只追加（`apps/agent-host/src/storage/migrations.ts`）：已执行过的条目不修改，需要变更结构时追加新版本
- Host 拉起的子进程一律经 `ProcessSupervisor`，不直接 `spawn`
- 客户端只开一条 WebSocket，所有订阅复用；Host 发出的单帧必须小于 8 MiB，超过会断开整条连接
- **国际化规范**：
  - 所有产品界面文案、菜单、托盘、通知、设置与错误提示统一写入 `apps/client/locales/zh-CN.json` 和 `apps/client/locales/en.json`，新增或修改文案须同步维护中英文词条与相同 `%{param}` 占位符，并遵循 `pnpm i18n:check`
  - UI 组件使用 `apps/client/src/platform/i18n.ts` 的 `t()` / `tp()`；纯逻辑模块（`stores/`、`services/`、供 `node:test` 直接导入的模块）使用 `apps/client/src/stores/i18n.ts` 的 `tr()` / `trPlural()`，不得导入 `nsh`
  - NSH 0.9.0 QuickJS 不提供 `Intl.PluralRules`，英文单复数一律通过 `tp()` / `trPlural()` 与 `.one`/`.other` 词条处理；语言切换与菜单/托盘刷新须保持响应式且不重复注册事件或快捷键
  - 英文产品术语统一使用 `Session` / `New Session` / `Side Chat` / `Convert to Child Session` / `Fork Session` / `Workbench` / `Overview` / `Changes` / `Files` / `Delegate` / `Delegation`（`Thread` 仅用于底层引擎线程）
  - 禁止改写用户内容、项目名、用户自定义标题、历史消息、AI 回复、AI prompt、终端输出、第三方原始错误或内部协议/数据库字段名；稳定错误码在客户端映射翻译，未知错误保留原始诊断文本

## 测试、验收与发版纪律

### 自动化测试

- **按风险与成本补测**。持久化与迁移、权限与隐私、并发与恢复、协议兼容、复杂状态机及算法须验证关键不变量。已有覆盖充分时不新增，不因新增文件、函数、分支、修 bug 或审查轮次机械补测。短小纯逻辑测试可覆盖非显而易见的真实边界；新增大型夹具、数据库、Git、子进程或完整 Host 环境须对应具体高后果故障，且低成本验证无法覆盖。
- **测试范围**。Host 与客户端非 UI 逻辑使用 `node:test`，就近放置 `*.test.ts`。客户端测试不依赖 `nsh`，由 `tsconfig.test.json` 检查（不进 NSH tsconfig）。目录与依赖不决定测试价值；沿用不创建、修改、运行 UI 单测、快照及 E2E 测试的规则。
- **禁止变相 UI 单测与实现镜像**。单测通过不能证明真实界面与交互正确。视觉样式、排版与布局、滚动和锚点防跳动、弹窗定位、动画与流式展示节奏、拖拽手势及原生回调时序，即使抽成复杂的纯 TS 状态机，也不写 Node 模拟测试，须在实际应用中观察和操作验收。混合模块只验证脱离原生渲染、视口几何和交互事件后仍独立成立的数据与算法契约，如内容完整性、权限、编码安全、分页进度、资源上限及持久化顺序。不测常量自证、框架验真、普通默认值、薄包装及正例字段透传，不读源码猜实现。简单实现仅在保护安全与隐私默认拒止、跨版本持久化、外部协议与进程调用契约或有具体反例的共享领域不变量时例外。
- **断言稳定结果，禁止时序赌博**。优先断言状态、错误码、数据与副作用，不锁定浮动 `PROTOCOL_VERSION`、`MIGRATIONS.length` 或产品措辞（历史冻结边界、用户原文、第三方诊断与导出/协议文本契约除外；来源仅由文案表达时可对照预期 `tr(key)`，不为测试增加生产字段）。异步用事件、Promise 门控或可控时钟，禁止固定 `setTimeout` sleep 猜进度；允许必要超时保护及无完成信号的真实 I/O 有界条件轮询。
- **选择最低成本验证层**。按纯逻辑、内存协议回放（`PassThrough`）、假适配器（按脚本回放事件）编排、真实进程边界选择能捕获目标错误的最低层，跨层重复须能发现不同错误。复用夹具，优先向同类矩阵补最小输入，不为单分支复制整套 Host 或假 CLI，不把独立失败场景堆入超长测试导致短路遮蔽。真实 CLI 冒烟测试单独标记，仅在本地手动运行，不修改用户的 `~/.gemini`、`~/.codex` 等本机 CLI 配置，真实调用模型时优先使用低成本模型。
- **退场同步清理**。删除功能或停止支持旧数据入口时，同步清理已证实不可达的专属测试与夹具，保留新库建表、旧库拒开与防覆盖及仍可达历史数据的边界验证。临时兼容层注明可核实退场条件，仅保护仍承担的外部行为与安全约束。
- **实现与审查共担防膨胀责任**。新增重量级测试或审查要求补测时，须说明触发场景与后果、现有覆盖缺口及最低成本验证方式。不以缺少单测本身判缺陷，主动拦截重复夹具、变相 UI 测试、实现镜像及固定等待。开发中优先跑受影响模块检查，交付前集中执行一次全量允许的 `pnpm check`。

### 三环境隔离与验收分级

- 三个数据环境均长期保留，互不干扰：
  - **Suco**（`/Applications/Suco.app`、`~/.suco/`）：正式日常使用；**严禁用于开发或 AI 验证**
  - **Suco Dev**（`pnpm dev`、`.suco-dev/`）：人工快速开发与 `⌘R` 热重载调试
  - **Suco Verify**（`SUCO_VERIFY=1 pnpm package:macos`、`~/.suco-verify/`）用于 AI 实机与桌面自动化验收。同一时间仅允许一个任务操作 Verify。严格区分「界面数据清空」与「底层数据库完全初始化」。
    - **启动 Verify** 时，从仓库根目录在终端前台执行 `"apps/client/.nsh/dist-verify.noindex/Suco Verify.app/Contents/MacOS/SucoVerify"`，并在验收期间保持该终端会话运行。禁止使用 `open`、在随即退出的 shell 中用 `&` 后台启动或让桌面自动化工具代为启动。确认本次启动的 `SucoVerify` 进程仍在运行且对应的 Host 已就绪后，才能用 Computer Use 连接该实例。若进程已退出，须从终端重新直启并再次检查。
    - **界面数据清空（常规验收收尾标准）**：任务结束仅通过应用界面或业务删除操作清理本次创建的测试会话/项目，使界面投影（`projects` / `workspaces` / `threads` / `turns` / `items` 等）归零；允许底层 `~/.suco-verify/state.sqlite` 保留事件溯源历史（`events`）、命令幂等回执（`command_receipts`）、已完成 `outbox` 与 `host_meta` 身份配对，**禁止直接删库或手动删除数据库记录，也不引入后台自动清理机制**。
    - **底层数据库完全初始化（特殊场景，常规验收禁止）**：仅在明确要验证全新空库冷启动或数据库从 0 迁移、且确认独占 Verify 时按需评估执行；必须保证客户端 `storage.json` 与 Host `host_meta` 身份配对一致，严禁单边重置导致客户端与 Host 失配。
  - **Verify 冷启动存储保护**（NSH 0.10.0 起，`storage.json` 和 `storage.log` 必须成对备份、重置和恢复，缺失的文件也要记录并恢复其缺失状态）：仅在明确要测空白冷启动且确认无其他任务操作 Verify 时，才允许单次备份重置 `storage.json`；验收结束后须安全恢复并检查一致性（如哈希或字节比对），**禁止覆盖其他任务产生的修改**（归属异常时保留现场并报告）
  - **`SUCO_VERIFY_FEED` 限制**：`SUCO_VERIFY_FEED` 属于特殊更新测试，安装更新后可能切换至正式数据环境（`~/.suco/`），**仅允许在用户明确授权后执行，禁止常规 AI 验收使用**
- 涉及滚动、动画、拖拽、动态布局及原生交互时，须在 Suco Verify 中实际操作并观察全过程（包括过渡帧、连续操作与中断恢复）；单测、静态截图和源码推演不能替代真实体验验收。
- 桌面自动化验收需亮屏且可能短暂占用焦点，应集中在功能收口阶段一次性完成，不承诺后台无干扰。改动与验收分级：

| 改动类型                                   | 非 UI 检查     | Verify 打包 | 实机桌面验收                                          |
| ------------------------------------------ | -------------- | ----------- | ----------------------------------------------------- |
| 文档、注释                                 | 按需           | 不需要      | 不需要                                                |
| 简单文案、单个颜色                         | 需要           | 按需        | 按需                                                  |
| 纯后端逻辑                                 | 需要           | 通常不需要  | 通常不需要                                            |
| 数据处理、Git 操作                         | 需要           | 按影响范围  | 按影响范围                                            |
| 界面布局、间距调整                         | 需要           | 需要        | 需要                                                  |
| 新功能、复杂交互                           | 需要           | 需要        | 需要                                                  |
| 启动、退出、进程、原生权限、更新、数据迁移 | 需要           | 需要        | 需要                                                  |
| 正式版本发布                               | 完整非 UI 检查 | 开发期完成  | 开发期 Verify 完成（发版默认直发，按需手装 DMG 抽验） |

### 单任务临时目录与环境收尾

- 优先在内存中完成操作；新增 Host 业务代码及测试代码创建可丢弃临时目录时，**统一优先使用现有 `apps/agent-host/src/temp.ts` 管理机制**，明确正常、失败和异常退出时的回收责任（调用方负责正常与失败路径清理，异常退出遵循既有 `temp.ts` 隔离回收机制），不新增后台自动清理机制
- 任务级非代码临时文件（临时 Git 仓库、模拟数据、辅助脚本、日志）确实需要实体落盘时，**每个任务只创建一个独立临时根目录**（如 `/tmp/suco-task-<id>/`），禁止散落到 `/tmp` 顶层、桌面、下载目录或项目根目录，禁止循环无限创建目录
- 临时桌面辅助脚本必须安全处理错误（禁止 force-unwrap / `fatalError` / `precondition` 触发系统崩溃弹窗）
- 交付前只回收确认由本次任务创建且不再需要的临时内容，禁止用通配符跨任务批量删除；**最终嵌入交付报告的验收截图保存在持久化交付目录并写明路径**（与可丢弃临时目录分离），归属不明的文件保留并报告
- 实机验收后须确认全部测试进程已退出，并核查 `~/Library/Logs/DiagnosticReports/` 无新增 `SucoVerify-*.ips`；交付时简明写清：是否真实应用验收、是否打包验证、是否存在未关闭进程、是否残留临时文件、以及有意保留了哪些内容及原因

### 最终验收与交付代码一致性

- 本次交付的所有并行开发任务完成后，统一打包 Suco Verify 并集中验收。验收记录须标明打包时的代码状态，包括 Git 提交号及影响打包的未提交改动（含未跟踪文件）。
- 打包后若修改了影响运行行为的源码、资源、配置或国际化词条，须用最新代码重新打包，复验受影响的功能并更新验收记录。不得用旧包的验收结果证明后续改动已通过。

### 正式发版流程

- `apps/client/nsh.json` 同时是产品版本号（`version`）与构建号（`build`）的唯一配置来源（`scripts/release-macos.ts` 直接读取它生成 `v<version>` tag 与产物）。
- 正式升版时在同一个 `apps/client/nsh.json` 中同步提升 `version`（按更新比较规则）并递增 `build`（严格递增正整数）；日常开发（`pnpm dev`）、Verify（`SUCO_VERIFY=1`）和重复本地构建不自动写回或消耗 `build`。
- **仅改 `build` 无法触发当前 NSH 桌面整包更新**（更新器比较 `version`）。正式发布前须核对上一正式版；当缺少可信上一版记录（例如本地无 `v*` tag）时须明确人工核对，绝不把缺失的本地标签当成首次发布。
- `pnpm release:macos` 内置发版前只读校验（清单字段、工作区干净、`main` 分支、`origin` 仓库身份、本地 `HEAD` 与实际远端 `origin/main` 一致、远端标签及含草稿/预发布的 GitHub Releases 冲突与版本顺序）及产后只读校验（本地 `HEAD` 与工作区未变化、产物一致性、`latest.json.sig` Ed25519 密码学验签，详见 `scripts/verify-release.ts`），任一检查不通过或远端无法确认时直接非零退出，不输出可执行的 `gh release create` 发布命令。
- 正式发版严格按序执行（功能与界面验收在开发期通过 `Suco Verify` 完成，发版默认一次检查通过即直接发布；通过脚本输出的 `--target <40 位完整 SHA>` 将发布锁定到本次实际构建提交，已存在标签不能靠 `--target` 改指向）：
  1. 完成一次全量允许的非 UI 检查（`lint`、`fmt:check`、`i18n:check`、`typecheck`、非 UI 测试与 `build`）
  2. 整理并提交本次代码
  3. 核对上一正式版后，在 `apps/client/nsh.json` 中同步提升 `version` 与递增 `build` 并提交
  4. 推送 `main`，确认工作区干净且本地 `HEAD` 与 `origin/main` 一致
  5. 运行 `pnpm release:macos <release-notes.md>` 生成签名且公证的 zip、DMG 与签名更新清单，并等待内置校验与 Ed25519 验签通过。脚本从上一正式 Release 下载并验签清单，按签名清单校验同架构 ZIP，交给 `nsh update-manifest --previous`。没有对应 Release、上版缺少该架构或 NSH 判定节省不足 10% 时仅发整包。下载或校验失败会中止发布。
  6. 校验通过后，直接执行脚本打印的 `gh release create ... --target <40 位完整 SHA>` 上传发布，保留命令中列出的整包和差分附件（如需人工先装 DMG 抽验，则在执行该命令前暂停）

## 共享代码与审查

高扇出名单（运行时逻辑一有改动就需要审查）：

- `packages/protocol/**`
- `packages/shared/**`
- `apps/client/src/components/**`（Suco 组件库）
