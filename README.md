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
