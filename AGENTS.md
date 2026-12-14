# Suco

开源桌面 ADE：NSH（TSX）客户端 + Node.js Agent Host。Host 驱动用户本机已登录的 Claude Code、Codex 与 Antigravity，核心是多模型协作工作流。

## 目录

```
apps/agent-host/     Node.js Agent Host（Fastify），tsdown 打包为 dist/host.mjs 与 dist/daemon.mjs
  src/api/             鉴权、HTTP 路由、WebSocket RPC 与订阅、预览桥接
  src/checkpoints/     回合 checkpoint 与撤销（隐藏 git ref）
  src/delegation/      Suco MCP 工具（委派、续接、状态、取消、读取记录、邀请回复）
  src/export/          导出全部对话为 Markdown
  src/files/           `@` 文件索引（git ls-files，非 git 目录有上限地遍历）
  src/git/             概览的 Git 状态与 `.git` 监听、「改动」Tab 的变更与单文件 diff、会话级改动记录（file_touches）
  src/harnesses/       Provider 适配层（Claude Code、Codex、Antigravity）、权限映射、配额与 CLI 版本检测
  src/orchestration/   Orchestrator（命令 → 事件 → 投影 + outbox）、Effect Worker
  src/processes/       子进程管理（独立进程组、孤儿回收）
  src/resources/       资源存储、批注、工作区快照与不可变产物修订（消息只带 ResourceRef）
  src/rules/           规则 tab 列出的 AGENTS.md / CLAUDE.md
  src/search/          ⌘K 全局消息搜索（`threads.search`）
  src/sessions/        会话生命周期、跨模型交接（handoff）、旁聊、回滚与分叉、自动标题
  src/storage/         SQLite（node:sqlite）与 schema 迁移
  src/testing/         测试用的 Host 客户端与假适配工具
  src/workspaces/      工作区绑定与 checkout 身份识别
  src/daemon.ts        独立 loopback 守护进程入口（通过 fd 3 接收 bootstrap secret）
  src/host.ts          Host 核心装配与启动恢复
apps/client/         NSH 客户端，入口 App.tsx，配置 nsh.json（含设计变量与图标）
  ext/suco-native/     Rust 原生扩展（nshm）：文件夹选择、用系统应用打开文件等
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

- Node `^24.11.0 || >=26.0.0`（与 tsdown 一致，不支持 25；打包时内嵌官方签名的 Node 24 二进制），pnpm `12.26`，NSH 锁定 `=0.9.0`（`nsh.json` 写 `=0.9.0`，版本不符时 `nsh` 直接报错；`nsh update` 升级 CLI 本身，`nsh upgrade` 升级依赖的 nshm）
- `pnpm install`：安装依赖
- `pnpm dev`：启动 NSH 客户端（`nsh run`；改动客户端源码后窗口顶部出现「Update ready」，按 `⌘R` 或点击重新加载）。客户端按正式运行时路径拉起 Host（每次生成新 secret，开发数据在 `.suco-dev/`；正式打包版数据在 `~/.suco/`，隔离验证版在 `~/.suco-verify/`）。改动 Host 或共享包源码时脚本结束当前 Host，客户端按崩溃恢复流程自动拉起（改动 `PROTOCOL_VERSION` 后需按 `⌘R` 重载客户端）；Ctrl-C 或退出客户端时一并停止
- `pnpm check`：依次执行 `lint`、`fmt:check`、`typecheck`、`test`、`build`
- 单项命令：`pnpm lint` / `pnpm fmt`（写入）/ `pnpm fmt:check` / `pnpm typecheck` / `pnpm test` / `pnpm build`
- 客户端类型检查：`nsh check App.tsx`，同时生成 `apps/client/.nsh/`（tsconfig 继承文件，不提交）并编译 `ext/suco-native`（需 Rust 工具链 `cargo`）
- `pnpm package:macos`：构建并签名 `apps/client/.nsh/dist.noindex/Suco.app`（内嵌官方 Node 24 与 `host.mjs`，hardened runtime，Node 仅保留 `allow-jit`）。依赖 Rust 工具链、NSH `macos-linker` 组件（`nsh component add macos-linker`）及 Xcode 26+（`actool` 编译 `assets/icons/Suco.icon`）。常用环境变量：
  - `SUCO_NODE_BIN`：指定内嵌的官方 Node 24 二进制路径（默认检查当前 `process.execPath`）
  - `SUCO_SIGN_ID`：签名身份（默认取钥匙串中首个 `Developer ID Application`，否则 `Apple Development`，`-` 表示 ad hoc）
  - `SUCO_NOTARY_PROFILE`：Apple 公证所用的 `notarytool` 钥匙串 profile，设置后自动提交公证、装订票据并用 `spctl` 校验
  - `SUCO_ZIP=1`：额外生成更新用 zip 归档
  - `SUCO_VERIFY=1`：构建独立 id（`dev.suco.app.verify`）的验证版到 `.nsh/dist-verify.noindex/`，与已安装版本隔离数据与权限
- `pnpm release:macos <release-notes.md>`：为本机架构生成已签名且公证的更新 zip、安装用 DMG、更新清单及发布命令；需通过环境变量提供 `SUCO_NOTARY_PROFILE`（以及可选的 `SUCO_UPDATER_KEY`、`SUCO_NODE_BIN`）
- 性能分析：`nsh run App.tsx --target macos --fps --release` 以及 `--trace`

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

## 测试

- Host 核心逻辑编写 `node:test` 单元测试和集成测试，放在被测文件同目录（`*.test.ts`）
- 客户端纯逻辑（`stores`、`services` 中不依赖 `nsh` 的模块）同样编写 `node:test`，由 `tsconfig.test.json` 做类型检查，不进 NSH tsconfig
- Harness 集成测试使用按脚本回放事件的假适配器；真实 CLI 冒烟测试单独标记，仅在本地手动运行
- 不修改用户的 `~/.claude`、`~/.codex` 等本机 CLI 配置；真实调用模型时优先使用低成本模型

## 共享代码与审查

高扇出名单（运行时逻辑一有改动就需要审查）：

- `packages/protocol/**`
- `packages/shared/**`
- `apps/client/src/components/**`（Suco 组件库）
