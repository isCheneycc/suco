<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="SUCO — 面向多模型协作的开源原生桌面 ADE，支持 Codex 与 Antigravity 同会话跨引擎接力、原地单轮插话与可写范围隔离委派">
</p>

<p align="center">
  <a href="https://github.com/isCheneycc/suco/releases">下载 macOS 安装包</a>
  &nbsp;·&nbsp;
  <a href="#为什么选择-suco">SUCO 的特点</a>
  &nbsp;·&nbsp;
  <a href="#协作机制">协作机制</a>
  &nbsp;·&nbsp;
  <a href="#接下来属于你自己的-workflow">Workflow</a>
  &nbsp;·&nbsp;
  <a href="#安装与使用">安装与使用</a>
  &nbsp;·&nbsp;
  <a href="#本地开发与打包">本地开发</a>
</p>

**SUCO** 是一款面向多模型协作的开源原生桌面 ADE（Agentic Development Environment）。它直接驱动你本机已登录的 **Codex** 与 **Antigravity** CLI，把多模型分工放进同一套 macOS 原生工作台，而不是让你在多个终端窗口之间来回搬运上下文。

## 为什么选择 SUCO

也许你用过或听过 **T3 Code**、**Orca** 这类桌面编码代理工具——它们让多会话管理顺手了很多，但当我真正在日常里把不同模型分工协作（一个聊方案、一个后台改代码、另一个干净上下文做审查）时，还是在几个地方觉得不够顺手。**SUCO** 本来是我写给自己用的工具，后来为了把它打磨得更好选择了开源。

- **同会话跨引擎接力，上下文自动交接**
  在一条对话里随时从 **Codex** 切到 **Antigravity**（或换任意模型）。SUCO 为每个引擎维护独立的原生线程，按预算自动打包增量交接包注入目标模型，切过去立刻接住前文，不用重头复述需求。
- **「原地插话」与「后台委派」分轨协作，主对话永不阻塞**
  - 想听另一个模型给意见，直接 `@模型` 触发**原地单轮回复**或「仅本轮」，不切换主控、不产生多余会话。
  - 有重活要并行推进，通过本地 MCP 发起**后台委派**：子线程在隔离上下文与指定可写范围内运行（越界改动会自动标记），完成后结论自动交回主线；委派任务收进顶部活体条与独立「委派」Tab，跑 50 次委派也不会把左侧栏撑爆。
- **原生桌面渲染 + 本地常驻 Host，而非套壳浏览器**
  客户端基于 NSH（TSX → macOS AppKit）原生渲染，自带流式虚拟列表与菜单栏常驻；执行层是独立的本地 Node.js Agent Host（SQLite 事件溯源 + 隐藏 Git ref 回合检查点），窗口关闭、重载或 Host 意外崩溃都不会丢消息，重连按游标续传。
- **沿用你自己的订阅授权，全本地、零遥测**
  直接驱动本机已登录的 **Codex** 与 **Antigravity** CLI，沿用你原有的订阅额度、Skills、MCP 服务、插件以及项目 `AGENTS.md`。没有账号体系、没有云端上报、零遥测，所有对话与工作区数据都只保存在本地。

## 协作机制

<p align="center">
  <img src="./assets/readme/collaboration.svg" width="100%" alt="SUCO 三条协作轨道（同会话跨引擎接力、原地单轮插话、可写范围隔离委派）与本地 Node.js Host 架构">
</p>

## 接下来：属于你自己的 Workflow

每个开发者对 Agent 的理解、信任边界和使用习惯都不一样——有人习惯单模型一路写到底，有人习惯「定方案 → 后台实现 → 干净上下文审查 → 复核」的闭环，也有人只在关键节点才介入确认。工具不该把所有人塞进同一套固定流程。

**Workflow** 功能正在推进中：后续你可以按自己的开发习惯自由编排多模型步骤、触发时机与人工确认门禁，把顺手的协作方式沉淀成个人工作流，让 SUCO 去贴合你的节奏，而不是反过来适应工具。

## 安装与使用

1. **前置要求**：macOS（Apple Silicon / Intel），且本机已安装并登录至少一个受支持的 CLI（**Codex** 或 **Antigravity**）。
2. **下载安装**：前往 [GitHub Releases](https://github.com/isCheneycc/suco/releases) 下载对应架构的 `.dmg`，将 `Suco.app` 拖入「应用程序」即可启动，直接沿用你本机 CLI 的订阅授权。

## 本地开发与打包

### 环境要求

**日常开发：**

- Node.js `^24.11.0 || >=26.0.0`
- pnpm `12.26` · NSH `0.9.0`（与 `apps/client/nsh.json` 锁定版本一致）
- Rust 工具链（`cargo`，用于编译原生扩展 `apps/client/ext/suco-native`）

**按需打包 `.app` 额外条件：**

- 官方签名的 Node 24 二进制（通过 `SUCO_NODE_BIN` 指定）
- NSH `macos-linker` 组件（`nsh component add macos-linker`）及 Xcode 26+

### 贡献者默认流程

```bash
# 1. 安装依赖
pnpm install

# 2. 启动开发环境（运行 NSH 客户端并自动拉起本地 Agent Host，开发数据隔离在 .suco-dev/）
pnpm dev

# 3. 运行全量检查（lint、格式检查、国际化检查、类型检查、测试、构建）
pnpm check

# 4.（按需）打包隔离验证版（输出到 apps/client/.nsh/dist-verify.noindex/Suco Verify.app，数据隔离在 ~/.suco-verify/）
SUCO_VERIFY=1 SUCO_SIGN_ID=- SUCO_NODE_BIN=/path/to/official-node-24 pnpm package:macos
```

> **数据目录提示**：不带 `SUCO_VERIFY=1` 的普通正式构建会读写 `~/.suco/`（与日常正式安装的 `Suco.app` 共用数据目录）。本地开发和验证请优先使用 `pnpm dev`（`.suco-dev/`）或带 `SUCO_VERIFY=1` 的隔离验证包（`~/.suco-verify/`）。

<details>
<summary>维护者发布流程与项目目录结构</summary>

正式应用打包、签名、公证与发布属于维护者流程，详见 [`scripts/package-macos.ts`](scripts/package-macos.ts) 与 [`scripts/release-macos.ts`](scripts/release-macos.ts)：

- **正式打包**：`SUCO_NODE_BIN=/path/to/official-node-24 pnpm package:macos`（输出到 `apps/client/.nsh/dist.noindex/Suco.app`，读写 `~/.suco/`）
- **签名与公证变量**：`SUCO_SIGN_ID`（签名证书身份，`-` 为 ad hoc）、`SUCO_NOTARY_PROFILE`（`notarytool` 公证 profile）、`SUCO_ZIP=1`（生成更新用 zip 归档）
- **正式发版**：`pnpm release:macos <release-notes.md>`（生成已签名并公证的更新 zip、安装用 DMG 与更新清单）

```text
apps/
  agent-host/    本地 Node.js Agent Host（Fastify + SQLite + Harness 适配层）
  client/        NSH 原生桌面客户端（TSX 界面 + Rust 原生扩展 ext/suco-native）
packages/
  protocol/      Host 与客户端共享的协议类型与 zod schema
  shared/        两端共用的纯 TypeScript 工具函数
scripts/         本地开发、macOS 打包与发布脚本
```

</details>

## License

本项目基于 [MIT License](LICENSE) 开源。
