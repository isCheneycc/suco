# Suco

Suco 是一个面向多模型协作的开源桌面 ADE（Agentic Development Environment），由原生桌面客户端（NSH / TSX）与本地 Node.js Agent Host 组成，直接驱动本机已登录的编码代理 CLI。

## 核心能力

- **多引擎统一接入**：支持本机已登录的 Claude Code、Codex 与 Antigravity，在同一工作区中按需切换模型、推理强度与权限模式。
- **多模型协作工作流**：提供基于本地 MCP 的任务委派、子会话续接与追踪、邀请其他模型单轮回复，以及不打断主线的临时旁聊（`/side`）和会话分叉（`/fork`）。
- **本地 Agent Host 与状态恢复**：事件驱动的 Orchestrator 与 SQLite 持久化投影，配合独立子进程托管，支持断线续传与崩溃恢复。
- **项目上下文与代码变更管理**：内置 `@` 文件索引、工作区 Git 状态与单文件 diff 查看、并行会话改写冲突提示，以及基于隐藏 git ref 的回合检查点与撤销。
- **原生能力发现**：自动识别项目与用户级的 Skills、MCP 服务、插件与规则文件（`AGENTS.md` / `CLAUDE.md`）。

## 安装与前置要求

- **操作系统**：macOS（Apple Silicon / Intel）
- **下载安装**：前往 [GitHub Releases](https://github.com/isCheneycc/suco/releases) 下载对应架构的 `.dmg` 安装包。
- **编码代理 CLI**：本机需已安装并登录至少一个受支持的 CLI（Claude Code、Codex 或 Antigravity）；Suco 直接复用现有登录态，无需单独配置 API Key。

## 本地开发与构建

### 环境要求

- Node.js `^24.11.0 || >=26.0.0`（打包 `.app` 时需提供官方签名的 Node 24 二进制）
- pnpm `12.26`
- NSH `0.9.0`（与 `apps/client/nsh.json` 锁定版本一致）
- Rust 工具链（`cargo`，用于编译 `apps/client/ext/suco-native`）
- 打包 macOS 应用还需 NSH `macos-linker` 组件（`nsh component add macos-linker`）及 Xcode 26+

### 常用命令

```bash
# 安装依赖
pnpm install

# 启动开发环境（运行 NSH 客户端并自动拉起本地 Agent Host）
pnpm dev

# 运行全量检查（lint、格式检查、类型检查、测试、构建）
pnpm check

# 构建 macOS 应用包（apps/client/.nsh/dist.noindex/Suco.app）
SUCO_NODE_BIN=/path/to/official-node-24 pnpm package:macos
```

常用打包环境变量包括 `SUCO_NODE_BIN`、`SUCO_SIGN_ID`、`SUCO_NOTARY_PROFILE`、`SUCO_ZIP=1` 与 `SUCO_VERIFY=1`，详见 [`scripts/package-macos.ts`](scripts/package-macos.ts) 顶部注释。

## 项目结构

```
apps/
  agent-host/    本地 Node.js Agent Host（Fastify + SQLite + Harness 适配层）
  client/        NSH 原生桌面客户端（TSX 界面 + Rust 原生扩展 ext/suco-native）
packages/
  protocol/      Host 与客户端共享的协议类型与 zod schema
  shared/        两端共用的纯 TypeScript 工具函数
scripts/         本地开发、macOS 打包与发布脚本
```

## License

本项目基于 [MIT License](LICENSE) 开源。
