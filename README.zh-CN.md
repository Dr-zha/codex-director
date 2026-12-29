<p align="center">
  <img src="./assets/logo.svg" alt="Codex Director Logo" width="96" height="96" />
</p>

<h1 align="center">Codex Director</h1>

<p align="center">
  <strong>Antigravity 双脑协作插件：Gemini 担任对外产品与审美总监 · OpenAI Codex 担任后台异步工程执行器</strong>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="#核心理念">核心理念</a> ·
  <a href="#核心特性">核心特性</a> ·
  <a href="#安装指南">安装指南</a> ·
  <a href="#cc-switch-与第三方-key-适配">CC Switch 适配</a> ·
  <a href="#开发与测试">开发与测试</a>
</p>

---

## 核心理念

不同前沿模型在软件创作中各有所长：

- **Gemini（Antigravity 主代理）**：视觉审美、语言语感、交互品味、产品直觉与多模态看图能力更贴近人类审美。
- **OpenAI Codex**：长链路复杂编码、多文件重构、底层逻辑排查与测试闭环执行力极强。

**Codex Director** 不是简单的“传话筒”，而是为 Antigravity 打造的 **“创意总监（Gemini）× 首席工程师（Codex）”双脑工作室闭环**：

1. **意图与审美转译（Gemini）**：你只需用最自然的人话和感觉与 Gemini 沟通；Gemini 帮你整理成结构化的**《工程与审美契约》**（设计 Token、文案红线、文件白名单、验证命令）。
2. **后台异步施工（Codex via `codex app-server`）**：通过官方最新 JSON-RPC 2.0 `codex app-server` 在本地沙箱异步执行，支持中途实时纠偏（`turn/steer`）与交互式权限审批。
3. **双维度验收交付（Gemini）**：Codex 完工后，Gemini 同时核查代码 Diff 与实际视觉/文案体验——小细节亲手精修，逻辑缺陷复用同一 `thread_id` 精准打回返工，最终用优雅清晰的人话向你交付。

---

## 核心特性

- **智能自动分诊（默认开启）**：日常聊天、文案命名、小范围视觉/样式微调由 Gemini 独立秒级完成（零延迟开销）；多文件工程、后端逻辑、疑难调试和全栈开发自动起草契约派给 Codex——随时支持你一句口令覆盖。
- **原生对接 2026+ `codex app-server` 协议**：彻底告别已退役的 `codex mcp-server`，零命令行引号转义坑，跨 Windows / macOS / Linux 稳定运行。
- **异步句柄模式（根治 MCP 超时）**：`codex_dispatch` 1 秒内返回 `task_id`，配合事件驱动分段 `codex_wait`（≤25s 窗口，完工或审批瞬间唤醒），长耗时 5~10 分钟重构也不会断开。
- **实时中途纠偏 & 双向安全审批**：支持施工中途 `codex_steer` 注入纠偏指令；默认 `workspace-write` + `on-request` 审批路由，避免审批死锁，也绝不默认裸奔。
- **深度适配 CC Switch 与第三方中转 Key**：
  - **零密钥留存**：插件绝不保存或篡改密钥，只读解析 `~/.codex/config.toml`、`~/.codex/auth.json` 与 `model_catalog_json`。
  - **CC Switch 热切换自动重载**：你在 CC Switch 切换线路或模型后，插件自动感知配置指纹变化并在空闲时优雅重启 `codex app-server`，无需重启 Antigravity。
  - **Codex Desktop 噪声隔离**：自动屏蔽桌面端写入的 `notify` 与 `node_repl` 命名管道阻塞，冷启动压至 ~100ms 级。
  - **第三方中转容错诊断**：清晰提示 `modelNotFound` 与可用模型列表，中转不支持 `localImage` 时自动引导 Gemini 看图转文字精确纠偏。
- **双保险工作区安全护栏**：
  - **`PreToolUse` 写锁 Hook**：Codex 原地施工期间自动阻止 Gemini 并发编辑同一目录，杜绝互相覆盖。
  - **隔离 `git worktree` 模式**：大型重构一键在独立临时分支施工，验收通过再合并回主分支，不满意一键无痕丢弃。
- **Codex Studio 侧边栏可视化监工台（Antigravity MCP App）**：
  - 原生融入 Antigravity 侧边栏（`aux_pane`）与全局视图，自动同步宿主浅色/深色主题。
  - 实时查看事件时间线、一键点击 **允许/拒绝** 挂起审批、输入框实时纠偏/叫停、高亮查看代码 Diff、点击文件直跳 Antigravity 源码视图，以及一键挂载上下文回传给 Gemini。

---

## 前置条件

1. **Node.js `>= 20`**（位于系统 `PATH` 中）。
2. **OpenAI Codex CLI**（自动探测以下任意一种来源）：
   - 官方全局 CLI（`npm install -g @openai/codex` 或官方安装脚本）
   - Windows 商店 / macOS 版 **Codex Desktop** 内置 `codex.exe` / `codex`
   - VS Code / Cursor Codex 扩展内置二进制
   - 手动指定环境变量 `CODEX_DIRECTOR_BINARY`
3. **Antigravity**（支持插件与 MCP App）。

---

## 安装指南

### 方式一：下载 GitHub Release 开箱即用（推荐）

1. 在 [GitHub Releases](../../releases) 下载最新的 `codex-director-vX.Y.Z.zip`。
2. 解压出 `codex-director/` 目录到 Antigravity 全局插件目录：
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\codex-director\`
   - **macOS / Linux**：`~/.gemini/config/plugins/codex-director/`
3. 在 Antigravity 中对 Gemini 说：“检查 Codex 健康状态”，或点击侧边栏 `+` 号打开 **Codex Studio**。

### 方式二：源码构建安装

```bash
git clone https://github.com/Dr-zha/codex-director.git
cd codex-director
npm install
npm run check          # 类型检查 + 单元测试 + 编译后端与侧边栏单文件 UI
npm run install:local  # 自动打包安装到 ~/.gemini/config/plugins/codex-director
```

---

## CC Switch 与第三方 Key 适配

本插件原生兼容全部三种 Codex 鉴权方式，无需重复填写任何 Key：

1. **CC Switch + 第三方 OpenAI 兼容中转站（推荐）**：
   - 在 CC Switch 的 Codex 面板配置你的第三方中转 `base_url` 与 Key，并确保 **`wire_api = "responses"`**（新版 Codex CLI 已彻底移除旧 `wire_api = "chat"`）。
   - 如果中转站默认模型名与 `config.toml` 不一致触发 `modelNotFound`，可在 CC Switch 切换对应模型，或在对话中告诉 Gemini 指定某个模型名（如 `codex_dispatch` 的 `model` 参数或设置环境变量 `CODEX_DIRECTOR_MODEL`）。
2. **官方 OpenAI API Key**：配置系统环境变量 `OPENAI_API_KEY` / `CODEX_API_KEY` 或写入 `~/.codex/auth.json`。
3. **ChatGPT Plus / Pro / Team 订阅登录**：执行一次 `codex login` 即可自动复用登录态。

---

## 开发与测试

```bash
npm run typecheck   # 后端 + 前端严格 TypeScript 校验
npm test            # 全覆盖单测与集成测试（内置 Mock app-server，无需真实 Key）
npm run build       # 构建 dist/server.mjs、dist/guard-hook.mjs 与 dist/ui/dashboard.html
npm run check       # 一键运行全部检查
```

贡献指南请见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

---

## 开源协议

[MIT](./LICENSE)
