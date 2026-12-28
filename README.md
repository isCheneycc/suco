<a id="top"></a>

<p align="right"><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a></p>

![SUCO](./assets/readme/hero.png)

<p align="center">
  <a href="https://suco.work/">Website</a> ·
  <a href="https://github.com/isCheneycc/suco/releases/latest">Download for macOS</a> ·
  <a href="#development">Development</a>
</p>

**Suco** is an open-source, native macOS workspace for AI coding agents. Switch between Codex and Antigravity, ask for a second opinion, or delegate work in parallel, all in the same conversation.

![Suco workbench demo with a session list, a conversation about a search shortcut, and the resulting code changes](./assets/readme/workbench-en.png)

## Working together in one session

- **Hand off the conversation.** Plan a keyboard shortcut with Codex, then switch to Antigravity to implement it. Suco passes along the relevant context.
- **Ask for one reply.** Type `@Antigravity` to ask whether a new shortcut conflicts with the editor. Codex stays selected for your next message.
- **Delegate in parallel.** Have one agent check keyboard shortcuts while another writes tests. Their findings come back to the same conversation.

## Diagrams and interactive replies

A reply can mix Markdown, Mermaid flowcharts and interactive OpenUI views. Ask for a Mermaid flowchart when you want to trace a decision. Suco renders a subset of `flowchart` and `graph` syntax and keeps the source visible for unsupported diagrams.

**Upgrading from legacy cards.** Suco keeps the original messages. Older `suco-ui` cards are read-only. You can view or copy their source, and supported standalone flowcharts still render. Search covers available summaries, titles and static diagram labels. Values that depended on the old controls may no longer appear in results.

## Native app, local storage

Suco uses NSH and AppKit for its native interface. A local Node.js agent host runs the coding CLIs you’ve signed in to and stores session history in SQLite on your Mac. When you use an online model, its CLI sends requests to that provider.

## Development

Requires Node.js 24.x starting at 24.11 or Node.js 26+, pnpm 12.26, NSH 0.11.1, and Rust.

```bash
git clone https://github.com/isCheneycc/suco.git
cd suco
pnpm install
pnpm dev
```

<details>
<summary>Project structure, checks, and packaging</summary>

Run `pnpm check` to check and build the project. Packaging also requires an officially signed Node.js 24 binary, the NSH `macos-linker` component, and Xcode 26 or later.

```bash
nsh component add macos-linker
SUCO_VERIFY=1 pnpm package:macos
```

Development uses `.suco-dev/`. The verification build at `apps/client/.nsh/dist-verify.noindex/Suco Verify.app` uses `~/.suco-verify/`. A regular build shares `~/.suco/` with the installed app.

See [macOS packaging](./scripts/package-macos.ts) and [release tooling](./scripts/release-macos.ts) for signing and notarization.

- `SUCO_NODE_BIN=/path/to/official-node-24 pnpm package:macos` builds `apps/client/.nsh/dist.noindex/Suco.app`.
- `SUCO_SIGN_ID` selects the signing identity. `SUCO_NOTARY_PROFILE` selects the Keychain profile for notarization. Set `SUCO_ZIP=1` to include an update archive.
- `pnpm release:macos <release-notes.md>` prepares the full ZIP, DMG, and signed update manifest. It also includes a patch when the previous release has a verified ZIP for the same architecture and NSH can save at least 10% of the download.

```text
apps/
  agent-host/    Local Node.js host, Fastify, SQLite, and agent adapters
  client/        Native NSH client with a Rust extension
packages/
  protocol/      Shared protocol types and Zod schemas
  shared/        TypeScript utilities shared by the client and host
scripts/         Development, macOS packaging, and release scripts
```

</details>

## Roadmap

Custom workflows are planned. You’ll be able to save a sequence of tasks, choose an agent for each step, and decide when to pause for approval.

[MIT License](./LICENSE) · [Back to top](#top)
