# meilin

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/wurong10001/meilin)

现代化的 AI 聊天网页。纯静态前端 + Cloudflare Worker 服务端代理。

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
- 移动端适配，暗色主题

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

## GitHub 仓库与 Codespaces（无需 Meilin 后端）

GitHub 面板直接从浏览器调用 GitHub REST API，仓库/Codespaces 浏览与管理不经过 `index.js`、Cloudflare Worker 或其他 Meilin 后端。静态页面无法可靠跨域调用 GitHub OAuth 授权端点，因此先用本机 GitHub CLI 完成登录，再把 CLI token 粘贴到 Meilin：

```bash
gh auth login
gh auth refresh -h github.com -s codespace,read:user
gh auth token
```

在侧边栏 **设置 → GitHub** 粘贴 `gh auth token` 的输出并保存；侧边栏 **GitHub** 面板可查看仓库、列出/创建/启动/停止/删除 Codespaces。工作模式终端也提供 `gh codespace list`、`gh codespace create -r owner/repo [-b branch]`、`gh codespace start/stop/delete -c name` 和 `gh codespace ssh -c name` 命令。SSH 命令会尝试复制本机 CLI 命令，需在已登录 GitHub CLI 的本机终端中运行，浏览器工作台不会启动远程 shell。

访问令牌保存在当前浏览器的 localStorage，重开页面后仍可使用；在 GitHub 面板点“退出登录”会清除它。如需撤销 GitHub CLI 授权，运行 `gh auth logout`。CLI 的 `repo` 权限可访问私有仓库；Meilin 的插件代码在页面内运行且可访问页面存储，使用前请停用不可信插件。使用 GitHub 功能仍需浏览器能联网访问 GitHub；Meilin API/Worker 不需要配置或运行。

## 插件与系统插件

- **用户插件**：在页面「插件」面板粘贴 JS 或选择 `.js` 文件安装，可在插件列表中启用/停用/卸载。
- **系统插件**：仓库 `plugins/*.js`、`plugins/*.ts` 下的插件都是系统插件。运行 `npm run build:plugins` 会把它们打包进 `public/system-plugins.js`；页面启动时强制安装并保持启用，插件列表显示「系统」标签和锁图标，不提供停用开关与卸载菜单；运行时 `Plugins.setEnabled` / `Plugins.uninstall` 也会拒绝操作系统插件。
- 新增系统插件：在 `plugins/` 放入 `.js` 或 `.ts` 文件后执行（`.ts` 由 esbuild 转译，default export 为插件对象） `npm run build:plugins`，再提交生成的 `public/system-plugins.js`。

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
- **MoonBit wasm32 / CLI**：`sha1 <文本>` 与 `git hash-object <文件>` 由 MoonBit 编译的 SHA-1 模块计算（`moonbit/` → `public/wasm/sha1.wasm`）；搜索另有 MoonBit 命令行工具 `bin/search`（`moonbit/search/cli/`），用于本地批处理/调试请求构造与响应解析，浏览器不加载它；浏览器搜索插件用 TS/JS 实现（`plugins/web-search-plugin.ts`），网络请求由 `public/net-proxy.js` 单独处理（直连优先，失败时回退 `/api/net-proxy/`）
- **netcurl（libcurl 风格 wasm 网络库）**：`moonbit/netcurl/` → `public/wasm/netcurl.wasm`，导出 `curl_easy_init/setopt/perform/getinfo/cleanup` 等 libcurl 风格函数；JS host 适配层 `public/netcurl.js`（`window.NetCurl.request(spec)`）把 wasm 的请求交给 `MeilinNetProxy`，供插件/工作台以 C ABI 风格发起网络请求
- 输出区可滚动（最多保留 600 行），输入框支持 ↑/↓ 命令历史

**Git 代理**：浏览器同源限制通过 Worker 的 `/api/git-proxy/<host>/<path>` 转发（`isomorphic-git` 的 `corsProxy`），默认只允许白名单 `github.com,gitee.com,gitlab.com,codeberg.org`，且要求同源调用；可用 Worker 变量 `GIT_HOSTS`（逗号分隔）覆盖。**更新 `index.js` 后需要到 Cloudflare 重新部署 Worker**，否则线上工作台的 `git clone/fetch/pull` 会返回 404；其余 VFS / SHA-1 命令不依赖 Worker，push 静态文件后即可用。

**重新构建**（仓库已提交打包产物，日常修改不需要跑）：

```bash
npm install
npm run build        # 重新打包 vendor/workbench.js 并编译 public/wasm/{sha1,search}.wasm
# 或者分开：npm run build:vendor / npm run build:wasm
```

`npm run build:wasm` 需要 MoonBit 工具链（默认 `~/.moon/bin`，可用 `MOON_BIN` 指定）；`test/smoke.cjs` 已包含工作台全链路测试（VFS 命令、MoonBit SHA-1、本地 git smart HTTP 服务器的 clone/fetch/pull 与代理）。
