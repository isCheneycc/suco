<a id="top"></a>

<p align="right"><a href="./README.md">English</a> · <strong>简体中文</strong></p>

![SUCO](./assets/readme/hero.png)

<p align="center">
  <a href="https://suco.work/">官网</a> ·
  <a href="https://github.com/isCheneycc/suco/releases/latest">下载 macOS 版</a> ·
  <a href="#本地开发">本地开发</a>
</p>

**Suco** 是一款开源的 macOS 原生 AI 编程工作台。在同一个会话里，你可以让 Codex、Antigravity 和 Grok Build 接力写代码，随时请另一个模型提个建议，或把任务分给它们并行处理。

![Suco 工作台演示，左侧是会话列表，中间讨论搜索快捷键，右侧展示代码改动](./assets/readme/workbench-zh.png)

## 在一个会话里协作

- **跨模型接力**。先和 Codex 商量快捷键怎么设计，再切到 Antigravity 写代码。Suco 会把相关上下文一起带过去。
- **单轮插话**。输入 `@Antigravity`，问问新快捷键会不会和编辑器冲突。下一条消息仍由 Codex 接着处理。
- **并行委派**。让一个模型检查快捷键冲突，另一个同时补测试。任务完成后，结果会回到当前会话。

## 流程图与交互视图

一条回复可以混排 Markdown、Mermaid 流程图和 OpenUI 交互视图。想看清决策分支时，可以让模型画一张 Mermaid 流程图。Suco 支持部分 `flowchart` 和 `graph` 语法，遇到不支持的图会显示源码。

**旧版卡片升级说明**。Suco 保留历史消息原文。旧版 `suco-ui` 卡片改为只读，可以查看或复制源码，符合条件的独立静态流程图仍会显示。搜索可匹配已有的摘要、标题和静态图文字。依赖旧控件计算出的内容可能无法再搜到。

## 原生界面与本地数据

Suco 使用 NSH 和 AppKit 构建原生界面。本地 Node.js Agent Host 调用你已登录的编程助手 CLI，并将会话记录保存在 Mac 上的 SQLite 数据库中。使用在线模型时，CLI 会将请求发送给对应的模型服务商。

### 提供方 CLI 更新

侧栏的提供方更新提示来自上游版本检查。Suco 启动的日常 Antigravity 和 Grok 命令会禁用 CLI 自更新，不改变你在终端里的配置。你仍可在设置中手动更新支持的安装。提供方正忙时，先让会话和本地服务结束，再重新执行更新。

如果其他程序已经更新了同一来源的 CLI，Suco 会尽量保持当前工作，等该提供方空闲后重新检测并采用当时的安装。检测到账号或安装来源变化时，Suco 会暂停受影响的排队消息。核对新账号和消息后再手动恢复。Suco 只能识别检查时观察到的变化。

### 使用 Grok Build

安装 [Grok CLI](https://docs.grok.com/build/cli/headless-scripting) 2.0.25 或更高版本，用 `grok login --oauth` 登录。在 Suco 的提供方设置中选择系统安装或指定本机 `grok` 路径。Suco 通过 ACP 读取账号可用的模型，每个活跃会话独占一个 CLI 进程。

Grok Build 支持「审批」「自动」「代审」和「完全访问」。前三档分别使用 Grok 的 `default`、`acceptEdits` 和 `auto` [权限策略](https://docs.grok.com/build/features/permissions)。代审由 Grok 判断操作风险，必要时仍会请你确认。

Suco 通过 `grok usage --json` 读取套餐用量和重置时间。你也可以选用 Grok Build 模型生成会话标题。Suco 自动选用 Grok Build 时优先使用 Grok 系列模型，第三方模型可能需要额外点数，可手动选择。首轮对话摘录会交给一次独立的[无界面调用](https://docs.grok.com/build/cli/headless-scripting)，会消耗套餐额度，也可能出现在 CLI 本地历史中。如果 CLI 在临时目录中检测到钩子、MCP 服务、插件或项目，Suco 会跳过这次调用，保留原标题。

只读旁聊使用 Grok 的 Ask 模式和只读沙箱，并禁用 MCP 工具。Suco 不会复用旁聊的原生会话 ID。Grok CLI 仍会在本机[保存会话历史](https://docs.grok.com/build/features/sessions)，包括发给旁聊的主会话上下文。

**完全访问允许模型读写项目外的文件、运行命令并联网。** 委派默认继承会话权限。新环境以及明确清除环境数据后默认使用完全访问，升级保留原有权限。

## 本地开发

需要 Node.js 24.11 及以上的 24.x 版本或 26 及以上版本、pnpm 12.26、NSH 0.11.1 和 Rust 工具链。

```bash
git clone https://github.com/isCheneycc/suco.git
cd suco
pnpm install
pnpm dev
```

<details>
<summary>项目结构、检查与打包</summary>

运行 `pnpm check` 执行项目检查和构建。打包还需要官方签名的 Node.js 24 二进制文件、NSH 的 `macos-linker` 组件和 Xcode 26 或更高版本。

```bash
nsh component add macos-linker
SUCO_VERIFY=1 pnpm package:macos
```

开发模式使用 `.suco-dev/`。验证版输出到 `apps/client/.nsh/dist-verify.noindex/Suco Verify.app`，使用 `~/.suco-verify/`。普通打包版与已安装的正式应用共用 `~/.suco/`。

正式应用打包、签名、公证与发布属于维护者流程，详见 [`scripts/package-macos.ts`](scripts/package-macos.ts) 与 [`scripts/release-macos.ts`](scripts/release-macos.ts)：

- **正式打包**：`SUCO_NODE_BIN=/path/to/official-node-24 pnpm package:macos`（输出到 `apps/client/.nsh/dist.noindex/Suco.app`，读写 `~/.suco/`）
- **签名与公证变量**：`SUCO_SIGN_ID`（签名证书身份，`-` 为 ad hoc）、`SUCO_NOTARY_PROFILE`（`notarytool` 公证 profile）、`SUCO_ZIP=1`（生成更新用 zip 归档）
- `pnpm release:macos <release-notes.md>` 生成已签名并公证的完整 ZIP、安装用 DMG 与签名更新清单。上一正式版有通过校验的同架构 ZIP 且 NSH 能节省至少 10% 下载量时，一并生成差分包。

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

## 后续计划

我们计划支持自定义工作流，让你保存常用的协作步骤，指定每一步由哪个模型处理，以及哪些步骤需要你确认。

[MIT 许可证](./LICENSE) · [回到顶部](#top)
