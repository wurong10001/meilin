# meilin

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/wurong10001/meilin)

ChatGPT 风格的 AI 聊天网页。纯静态前端 + Cloudflare Worker 服务端代理。

> 点上面的按钮可一键部署到你自己的 Cloudflare 账户（需要公开仓库或你有权限的仓库；本仓库是私有的，请先 Fork 或自建公开仓库）。


```
用户浏览器（静态页）──→  CF Worker（/api/chat）──→  第三方 AI 域名
                        CF 只做流量代理，Key 只在服务端
```

## 功能

- 对话列表（本地保存）、新建 / 删除 / 重新生成
- 流式回复（SSE），Markdown 渲染 + 代码高亮 + 一键复制
- 双模式：
  - **服务器配置**（默认）：Key 存 CF 环境变量，浏览器开发者工具里看不到
  - **自定义 OpenAI 接口**：在设置里自己填 Base URL / 令牌 / 模型，浏览器直连，令牌只存本机
- **排队模型通道**：使用 `nim-key` 环境变量，访问 `https://integrate.api.nvidia.com/v1`
- 移动端适配，暗色主题

## 排队模型

本项目支持通过 `nim-key` 访问排队模型。模型列表为固定的 16 个模型，按模型名 A-Z 排序，无需手动输入：

| 模型 ID | 说明 |
|---|---|
| bigcode/starcoder2-15b | Starcoder2 代码模型 |
| google/gemma-3-12b-it | Gemma 3 大型 |
| google/gemma-3-4b-it | Gemma 3 中型 |
| minimaxai/minimax-m3.1-flash | 迈克斯 AI |
| moonshotai/kimi-k3.1-pro | 月之光 Kimi 大模型 |
| nvidia/nemotron-3-nano-omni-30b-a3b-reasoning | 诺亚谷 Omni 推理版 |
| nvidia/nemotron-3-ultra-550b-a55b | 诺亚谷超大模型 |
| nvidia/nemotron-3.5-bolt-e4b | 诺亚谷 bolt 版 |
| nvidia/nemotron-3.5-lightning-30b-a3b | 诺亚谷 lightning 版 |
| nvidia/nemotron-3.5-super-vl-120b-a12b | 视觉语言模型 |
| poolside/laguna-xs-2.1 | Poolside 编程模型 (256K 上下文) |
| qwen/qwen4-35b-a3b | 通义千问 Qwen4 |
| stepfun-ai/step-5-preview | 步步科技 step-5 |
| thinkingmachines/inkling-2-mini | Inkling 小型模型 |
| thinkingmachines/inkling-2-small | Inkling 中型模型 |
| z-ai/glm-5.3-flash | 智谱 glm-5 |

### 部署到 Cloudflare（添加排队模型支持）

在 Worker 设置中额外添加：

- `nim-key` — 排队模型 API Key，类型选 **Secret**

### 队列等待

排队模型在高并发时可能返回 429 状态码，表示模型排队中。此时请稍后重试。

## 部署到 Cloudflare（从 GitHub 仓库）

## 部署到 Cloudflare（从 GitHub 仓库）

1. Fork 或推送本仓库到 GitHub（建议**私有**仓库）
2. 登录 Cloudflare → **Workers & Pages** → 创建 → 选择 **从 GitHub 仓库部署 Worker**
3. 选择 `meilin` 仓库，构建配置：
   - 构建命令留空（或 `npm run build`，无构建步骤）
   - 部署目录 / Main：`index.js`
   - 静态资源目录：`public`
4. **配置服务端模型（可选）**：
   - 进入 Worker → **设置 → 变量和机密 → 添加**
   - `URL` — 第三方 AI 域名（OpenAI 兼容），如 `https://api.deepseek.com/v1`，类型选**文本**
   - `KEY` — 令牌，如 `sk-...`，类型选 **Secret**（保存后不可见）
   - `MODEL` — 默认模型（可选），如 `deepseek-chat`
5. 部署完成，打开 `https://<worker>.workers.dev`。如果暂时不配置服务端模型，也可以先部署页面，再通过设置添加自己的模型提供商。

> `URL` 和 `KEY` 仅在使用服务器配置的模型时需要；未配置时页面仍可部署，但服务器模型不可用。不要把令牌写入仓库。

## 本地开发

```bash
# 方式一：零依赖 Node 服务
URL="https://api.deepseek.com/v1" KEY="sk-..." node index.js

# 方式二：wrangler（更贴近 CF 环境）
echo 'URL="https://api.deepseek.com/v1"' > .dev.vars
echo 'KEY="sk-..."' >> .dev.vars
npx wrangler dev
```

打开 http://localhost:3000

## 安全设计

| 威胁 | 防护 |
|---|---|
| 用户用开发者工具看 Key | Key 只在服务端环境变量，前端代码、响应均不含 |
| `/api/config` 泄漏 | 只返回「是否已配置」和默认模型名 |
| 别的网站盗调你的接口 | 同源校验（Origin），跨站请求 403 |
| 路径穿越 | 静态文件服务已做归一化防护 |
| Key 提交到仓库 | `.gitignore` 排除 `.dev.vars`；建议仓库设为私有 |

## 目录结构

```
├── index.js            CF Worker 入口（也是本地 Node 服务）
├── wrangler.toml       CF 配置：main / assets / 必需变量
├── public/             静态前端
│   ├── index.html
│   ├── app.js          页面逻辑（无任何服务端 Key）
│   ├── style.css
│   └── markdown.js     Markdown 渲染器
└── .dev.vars           本地密钥（.gitignore 已排除，不要提交）
```

## 自定义 OpenAI 接口模式

打开网页 → 设置 → 「自定义 OpenAI 接口」→ 填 Base URL、令牌、模型。

此模式浏览器直连第三方域名，不经服务器；令牌只存在本机 localStorage。适合：
- 本地部署的模型（Ollama `http://127.0.0.1:11434/v1`）
- 不想配置 CF 环境变量的场景

## 工作台模式（浏览器内 VFS / Git / MoonBit wasm）

输入框行模型选择器旁的「聊天 ⇄ 工作台」按钮切换模式：**聊天模式保持原有 chatbot 行为**；工作台模式是独立环境，不显示聊天消息，输入框变成工作台命令输入框。

工作台能力（全部在浏览器本地执行）：

- **虚拟文件系统**：`/workspace`（LightningFS → IndexedDB 持久化），刷新后保留；`ls / cd / pwd / cat / write / echo > / mkdir / touch / rm` 等命令
- **Git 增量缓存**：`git clone <url> [目录]`（浅克隆）、`git fetch`、`git pull`、`git status`、`git log`、`git remote`，基于 isomorphic-git，后续拉取只请求缺失对象
- **MoonBit wasm32**：`sha1 <文本>` 与 `git hash-object <文件>` 由 MoonBit 编译的 SHA-1 模块计算（`moonbit/` → `public/wasm/sha1.wasm`）
- 输出区可滚动（最多保留 600 行），输入框支持 ↑/↓ 命令历史

**Git 代理**：浏览器同源限制通过 Worker 的 `/api/git-proxy/<host>/<path>` 转发（`isomorphic-git` 的 `corsProxy`），默认只允许白名单 `github.com,gitee.com,gitlab.com,codeberg.org`，且要求同源调用；可用 Worker 变量 `GIT_HOSTS`（逗号分隔）覆盖。**更新 `index.js` 后需要到 Cloudflare 重新部署 Worker**，否则线上工作台的 `git clone/fetch/pull` 会返回 404；其余 VFS / SHA-1 命令不依赖 Worker，push 静态文件后即可用。

**重新构建**（仓库已提交打包产物，日常修改不需要跑）：

```bash
npm install
npm run build        # 重新打包 vendor/workbench.js 并编译 public/wasm/sha1.wasm
# 或者分开：npm run build:vendor / npm run build:wasm
```

`npm run build:wasm` 需要 MoonBit 工具链（默认 `~/.moon/bin`，可用 `MOON_BIN` 指定）；`test/smoke.cjs` 已包含工作台全链路测试（VFS 命令、MoonBit SHA-1、本地 git smart HTTP 服务器的 clone/fetch/pull 与代理）。
