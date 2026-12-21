# 工作模式接入 OpenClaude 方案

> 目标：让 Meilin 的「工作模式」使用 `/root/workspace/github/openclaude/` 的源码能力（agent loop、文件/命令工具、权限控制、多轮任务），而不是只依赖当前浏览器内的虚拟文件系统（VFS）与内置 5 个工具。
>
> 状态：方案设计（未实现）。基线：meilin `64f1fb7`、openclaude `d70d40a`（v0.39.0）。

---

## 一、现状梳理

### 1.1 Meilin 工作模式现状

- **入口**：`public/app.js` 的 `setMode('workbench')` / `applyMode()`，在输入框模式选择器切换「聊天 ⇄ 工作模式」。
- **执行环境**：浏览器内 VFS（`public/workspace.js`，LightningFS + IndexedDB，根 `/workspace`），提供 `ls/cd/pwd/cat/write/echo/mkdir/touch/rm/sha1/git/gh` 等模拟命令；不连接真实操作系统。
- **AI 工具**：`public/app.js` 的 `getWorkbenchTools()` / `runWorkbenchTool()`，内置 `readFile/writeFile/listFiles/deletePath/mkdir`（全部操作 VFS），外加插件注册的 `web_search` 等工具。
- **对话**：工作模式复用聊天消息流，`streamReply()` → `requestChat()` → `fetchSSE()` → `eventLog` 渲染；工具调用通过 `/api/chat`（Cloudflare Worker）或用户自定义 OpenAI 兼容 Provider 发起。
- **服务端**：`index.js`（Cloudflare Worker / 本地 Node 服务），只有 `/api/chat`、`/api/models`、`/api/config`、`/api/net-proxy`、`/api/git-proxy` 等 HTTP 代理，**不能启动子进程或访问真实文件系统**。

### 1.2 OpenClaude 源码能力

`/root/workspace/github/openclaude/` 是一个 Node/Bun 的 TypeScript coding-agent CLI/SDK：

| 能力 | 源码位置 |
|---|---|
| 编程 Agent 主循环 | `src/QueryEngine.ts`、`src/query/` |
| SDK 对外查询接口 | `src/entrypoints/sdk.d.ts`、`src/entrypoints/sdk/query.ts`、`src/entrypoints/sdk/index.ts` |
| Query 会话接口（`setModel`/`interrupt`/`respondToPermission`/`rewindFiles` 等） | `src/entrypoints/sdk.d.ts` 的 `Query`、`QueryOptions` |
| 工具系统与内置工具 | `src/Tool.ts`、`src/tools.ts`、`src/tools/BashTool/`、`FileReadTool/`、`FileEditTool/`、`FileWriteTool/`、`GlobTool/`、`GrepTool/`、`WebSearchTool/`、`WebFetchTool/`、`AgentTool/`、`Task*`、`SkillTool/`、`MCPTool/` 等 |
| 现成 headless gRPC 服务（双向流） | `src/grpc/server.ts`、`src/proto/openclaude.proto`、`scripts/start-grpc.ts`、`docs/grpc-server.md` |
| 模型 Provider 配置 | `OPENCLAUDE_USE_OPENAI=1` + `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL`，或 `.openclaude-profile.json`（见 `README.md`） |
| 构建产物 | `bun run build`（`scripts/build.ts`）→ `dist/cli.mjs`、`dist/sdk.mjs`；包入口 `@twigpine/openclaude/sdk` |
| 运行要求 | `engines.node >= 24.22.1`；bun 1.4.4（当前环境 node v24.22.3、bun 已装，尚未 `bun install` / 构建 `dist`） |

关键点：OpenClaude 的 `query()` 返回 `Query`（`AsyncIterable<SDKMessage>`），支持 `options.cwd`、`options.model`、`options.permissionMode`、`options.canUseTool` / `onPermissionRequest`、`includePartialMessages`、`abortController`、`env`、`mcpServers` 等；事件类型包括 `assistant`、`user`（含 tool_result）、`stream_event`、`permission_request`、`result`、`system:init`、`permission_timeout`、`agent_load_failure` 等。

---

## 二、方案选型

| 方案 | 思路 | 优点 | 缺点 | 结论 |
|---|---|---|---|---|
| **A. 本地 Bridge + OpenClaude SDK（推荐）** | 在用户本机/远程主机跑一个小型 Node/Bridge 服务，引入 `@twigpine/openclaude/sdk`（或本地源码 `link`），通过 HTTP+SSE 暴露给 Meilin 前端；工具在真实主机执行 | 完整复用 OpenClaude 能力（Bash/文件编辑/Grep/Glob/MCP/Agent/权限），无需改动 OpenClaude 核心，Meilin 保持静态部署 | 需要本机/远程主机运行 Bridge；Cloudflare 纯静态部署下无本地主机不可用 | **首选** |
| B. 复用 OpenClaude gRPC headless 服务 | 直接跑 `npm run dev:grpc`（`:50051` bidi stream），浏览器经 grpc-web/网关接入 | 已有协议与 server 实现（`src/proto/openclaude.proto`），可跨语言 | 浏览器原生不支持 gRPC，需要 Envoy/grpc-web 代理；权限/取消/流式映射仍需额外层；无认证 | 备选，可作为 Bridge 的参考/演进方向 |
| C. 浏览器内嵌 QueryEngine + VFS adapter | 把 `QueryEngine`/`Query` 打包进浏览器，用 LightningFS 实现自制工具 | 无需本地进程 | OpenClaude 依赖大量 Node API（子进程、fs、MCP 等），Bash/终端类工具无法运行；打包与兼容成本极高；工具集大幅缩水 | 不推荐（仅可做受限的 VFS 版） |
| D. 编译 CLI 到 wasm | — | — | 不现实（依赖 Node 运行时、原生模块、子进程） | 否 |

**建议采用方案 A**：Meilin 增加「OpenClaude Bridge」适配层；浏览器工作模式远程驱动本地/远程主机上的 OpenClaude Agent；现有浏览器 VFS 工作台保留为「本地虚拟工作台」离线模式。

---

## 三、推荐架构（方案 A）

```
┌────────────────────────────── Meilin 浏览器 ──────────────────────────────┐
│ 工作模式 UI（现有消息区 + 终端面板）                                       │
│  - 输入框：AI 任务 / 本地 VFS 命令（按当前引擎路由）                       │
│  - 消息流渲染：复用 eventLog（thinking / text / tool_call / tool_result）  │
│  - 权限弹窗：允许一次 / 始终允许 / 拒绝                                    │
│  - 会话栏：Bridge 会话 id、所选模型、权限模式、工作目录                    │
│        │  SSE(events)            ▲ POST /permission, /interrupt            │
│        ▼                         │                                          │
│  public/openclaude-client.js（新增，SSE/HTTP 客户端 + 事件映射）           │
└────────┬───────────────────────────────────────────────────────────────────┘
         │ HTTP 127.0.0.1:8787（可配置为远程主机；Bearer Token）
┌────────▼───────────────────────────── 主机 ────────────────────────────────┐
│ bridge/server.mjs（新增，Node/Bun 常驻）                                    │
│   会话管理 / 鉴权 / SSE 转发 / 权限中转 / 中断                               │
│        │ 调用                                                              │
│        ▼                                                                    │
│ @twigpine/openclaude/sdk（npm 或 link 本地源码）                            │
│   query({prompt, options}) → Query(AsyncIterable<SDKMessage>)               │
│   - cwd: 工作目录                                                           │
│   - model + env: provider 映射                                              │
│   - canUseTool / onPermissionRequest / abortController / includePartialMessages │
│        │                                                                    │
│        ▼                                                                    │
│ OpenClaude QueryEngine + tools（Bash/FileRead/FileEdit/Glob/Grep/MCP/Agent…）│
│        │                                                                    │
│        ▼                                                                    │
│ 真实文件系统 / Shell / Git / 网络（用户授权的目录）                        │
└────────────────────────────────────────────────────────────────────────────┘
```

说明：
- Meilin 的 `/api/chat`（Worker）**不参与** OpenClaude 工作模式的模型调用；OpenClaude 自己按 provider 配置直接调用 LLM。这样可完整保留 OpenClaude 的 agent loop/tool loop/权限控制（Meilin 现有 `streamReply` 的工具循环只用于聊天/本地 VFS 模式）。
- 如果希望 OpenClaude 也走 Meilin Worker 的免费模型/排队模型，Bridge 可作为「OpenAI 兼容适配」：把 Meilin Worker 的 `/api/chat` 包装成 `OPENAI_BASE_URL` 的 `/chat/completions`，或用 Bridge 端自有 provider 配置（见 §7）。
- 现有插件系统（`web_search` 等）在 OpenClaude 模式下默认不注入，避免与 OpenClaude 内置 `WebSearchTool` 重复；可配置保留 Meilin 工具。

---

## 四、Bridge 服务设计

### 4.1 目录与依赖（新增）

```
bridge/
├── package.json          # 依赖 @twigpine/openclaude（或本地 link）、无框架优先
├── server.mjs            # HTTP 服务 + SSE + 会话管理（Node >= 24.22.1）
└── config.example.json   # 端口、token、允许的 cwd 根目录、默认 provider
```

推荐接入方式（二选一）：
1. **源码 link（符合「基于源码」）**：openclaude 仓库先 `bun install && bun run build`，再在 `bridge/package.json` 用 `"@twigpine/openclaude": "link:/root/workspace/github/openclaude"`（或相对路径），`import { query } from '@twigpine/openclaude/sdk'`。
2. **npm 包**：`@twigpine/openclaude`（版本固定），无需本机构建。

> 当前检查：`/root/workspace/github/openclaude` 尚无 `node_modules` 与 `dist/`；需先 `bun install && bun run build`。本机 Node v24.22.3 满足 `engines >= 24.22.1`，Bun 已安装。

### 4.2 HTTP 接口

默认监听 `127.0.0.1:8787`（不默认对外网开放）；所有接口需 `Authorization: Bearer <bridgeToken>`（Token 在 Meilin 设置里配置，Bridge 启动时可自动生成并打印/写入本机 `.bridge-token`）。

| 方法 & 路径 | 请求 | 响应 | 说明 |
|---|---|---|---|
| `GET /health` | — | `{ok, version, openclaudeVersion}` | 探测 Bridge 在线 |
| `GET /config` | — | `{defaultCwd, allowedCwdRoots, engines, models?}` | 能力发现（供 Meilin 设置下拉） |
| `POST /session` | `{cwd, model, provider?, permissionMode?, allowedTools?, disallowedTools?, systemPrompt?}` | `{sessionId}` | 创建 OpenClaude 会话；`cwd` 必须在 `allowedCwdRoots` 内 |
| `POST /session/:id/prompt` | `{message}` | `text/event-stream`（正常化事件流，见 4.3） | 发送一轮任务；一个 SSE 流表示一次 turn |
| `POST /session/:id/permission` | `{requestId, toolUseId, behavior:'allow'|'deny'}` | `{ok}` | 回应 `permission_request`；Bridge 用 `toolUseId` 调 `Query.respondToPermission(toolUseId, decision)`（30s 超时前） |
| `POST /session/:id/interrupt` | — | `{ok}` | 中断当前 turn（`query.interrupt()` / abort） |
| `DELETE /session/:id` | — | `{ok}` | 关闭会话（`query.close()`） |
| `GET /session/:id` | — | `{sessionId, cwd, model, running, historyMeta}` | 会话状态（可选） |

### 4.3 SSE 事件契约（Bridge → Meilin）

统一事件对象（每条 `data: {...}\n\n`）：

```json
{"type":"thinking","text":"..."}
{"type":"text","delta":"..."}
{"type":"tool_call","id":"toolu_...","name":"Bash","input":{"command":"ls"}}
{"type":"tool_result","id":"toolu_...","name":"Bash","output":"...","is_error":false}
{"type":"permission_request","requestId":"req_...","toolName":"Bash","toolUseId":"toolu_...","input":{...},"expiresInMs":30000}
{"type":"system","subtype":"init","sessionId":"...","model":"...","tools":[...]}
{"type":"result","subtype":"success","result":"...","usage":{...},"totalCostUsd":0.01,"numTurns":3}
{"type":"error","message":"..."}
{"type":"done"}
```

映射规则（OpenClaude `SDKMessage` → Meilin 事件）：
- `system` + `subtype: 'init'` → `system`（会话初始化信息，携带 model/tools/session id）
- `stream_event` / `assistant.message.content[]`：
  - `thinking` 块 → `thinking`
  - `text` 块 → `text`（有 partial 时按 delta 输出，无则整段）
  - `tool_use` 块 → `tool_call`（id/name/input）
- `user.message.content[]` 中 `tool_result` → `tool_result`（id、is_error、文本/JSON 内容）
- `permission_request` → `permission_request`（附带 request_id/tool_name/tool_use_id/input）
- `permission_timeout` → `error` 或 `permission_timeout`（UI 提示超时，agent 端按 deny 处理）
- `result`（成功/失败、`error_max_turns` 等）→ `result` / `error`，附 usage/cost
- 流结束（Query 迭代器结束/abort）→ `done`

Meilin 侧可直接复用现有 `msg.eventLog` 的 `thinking` / `text` / `tool_call` 渲染，另扩展 `tool_result`（或合并进现有 tool_call 详情）与 `permission` 事件；复用 `public/app.js` 中 `renderEventLog()`、工具卡片、`bindToolCallToggles()`。

### 4.4 Bridge 中调用 SDK 的骨架

参考 `src/entrypoints/sdk.d.ts` / `src/entrypoints/sdk/query.ts`：

```js
import { query } from '@twigpine/openclaude/sdk'

const pendingPermissions = new Map() // requestId -> resolver
let activeQuery = null

const q = query({
  prompt: userMessage,
  options: {
    cwd,
    model,
    permissionMode: 'default',
    includePartialMessages: true,
    abortController: currentAbort,
    // provider 配置通过 env 注入（见第七节）
    env: providerEnv,
    // 权限：SDK 安全默认是拒绝；必须提供以下两者之一
    onPermissionRequest(msg) {
      // msg.type === 'permission_request'
      sseWrite({ type: 'permission_request', requestId: msg.request_id,
        toolName: msg.tool_name, toolUseId: msg.tool_use_id, input: msg.input })
      pendingPermissions.set(msg.request_id, msg.tool_use_id)
    },
    canUseTool(name, input, opts) {
      // 可选的自动策略（如只读工具自动允许）；需人工确认的走 onPermissionRequest 流程
      return Promise.resolve({ behavior: 'allow' })
    }
  }
})

for await (const m of q) {
  // 根据 m.type 映射到 4.3 的事件并写入 SSE
}
```

权限响应（注意：入参是 `tool_use_id`，不是 `request_id`；SDK 有 30s 超时 `_permissionTimeoutMs` 可调）：
```js
q.respondToPermission(msg.tool_use_id, {
  behavior: allow ? 'allow' : 'deny',
  message: allow ? undefined : '用户拒绝',
  decisionReason: { type: 'mode', mode: 'default' }
})
```
中断：`q.interrupt()`（或 `abortController.abort()`）。

---

## 五、Meilin 前端改造点

| 文件 | 改动 |
|---|---|
| `public/index.html` | 工作模式新增 Bridge 状态条 / 会话栏；权限弹窗 DOM；必要时加载 `openclaude-client.js` |
| `public/app.js` | ① 设置项：OpenClaude 开关/Bridge URL/Token/默认工作目录/权限模式/允许工具；② 工作模式请求路由：引擎为 OpenClaude 时走 `openclaude-client.js` 而非 `/api/chat`；③ 事件适配：把 Bridge SSE 事件写入 `msg.eventLog` 并复用渲染；④ 权限弹窗与 `POST /permission`；⑤ 中断按钮调用 `/interrupt`；⑥ 保持现有本地 VFS 模式作为可选引擎 |
| `public/openclaude-client.js`（新增） | 封装 Bridge HTTP/SSE：health、session 创建、prompt 流解析、permission、interrupt、close；事件解析与重连/错误处理 |
| `public/style.css` | 权限弹窗、Bridge 状态、引擎切换等样式（复用现有 `.modal`/`.slide-panel`/`.thinking-block`/`.tool-call-block`） |
| `index.js` | 无需改动（Bridge 是独立进程，不经过 Worker）；若要远程访问 Bridge，可另加反向代理（不建议直接把 8787 暴露公网） |

工作模式 UI 交互建议：
1. 设置中新增「工作模式引擎」：`本地虚拟工作台（VFS）` / `OpenClaude（Bridge）`；默认保持本地，选 OpenClaude 后可测试连接 `GET /health`。
2. 选 OpenClaude 时，终端面板不再作为主互动（或变成只读日志），输入框/AI 对话发送给 Bridge；输出流按现有消息/工具卡片呈现；`Bash` 输出作为 tool_result 展示。
3. 权限模式 UI：默认（每次询问）/ 自动接受编辑 / 仅计划 / 跳过权限（不推荐）；`canUseTool` 自动放行只读工具，写入/执行类工具弹窗确认。
4. 会话恢复：保存 `bridgeSessionId` 与本地 chat 映射；刷新后可 GET/DELETE；或先不做持久化，重启后新建（P0）。

---

## 六、工作模式与现有功能的边界

- **聊天模式**：完全不变。
- **本地 VFS 工作模式**：保留为离线/无 Bridge 模式；现有 `Workspace`、`WORKBENCH_TOOLS`、`runWorkbenchTool` 不动。
- **OpenClaude 工作模式**：工具执行在 Bridge 主机，Meilin 不再发送 `WORKBENCH_TOOLS`/插件工具，避免双套工具冲突；`web_search` 系统插件在此模式下不注入（OpenClaude 自带 `WebSearchTool`），后续可加开关。
- **模型选择**：OpenClaude 模式下由 Bridge 端模型/Provider 决定（或由 Meilin 把所选模型映射为 env，见下）；聊天/VFS 模式仍用 Meilin 现有模型选择器。
- **文件修改的可视化**：OpenClaude 的 FileEdit/Write 工具在主机落盘；Meilin 仅展示 tool_result/diff 文本。若需要可视化 diff，可后续在 Bridge 事件中附带 diff（OpenClaude tool_result 中可能包含 diff 字段，需适配）。

---

## 七、模型与 Provider 映射

OpenClaude 通过环境变量或 `.openclaude-profile.json` 选择 provider（README「Fastest OpenAI setup」「Fastest local Ollama setup」）：

```bash
OPENCLAUDE_USE_OPENAI=1
OPENAI_BASE_URL=https://<provider>/v1
OPENAI_API_KEY=sk-...
OPENAI_MODEL=deepseek-chat
```

（不同网关可能需要 `OPENCLAUDE_USE_OPENAI=1`；部分 gateway 需要各自专属环境变量，详见 README「Supported Providers」；具体以 openclaude 版本文档为准。）

建议 Bridge 的 provider 来源优先级：
1. **Bridge 本地配置**（`.env` / config）——推荐：API key 不经过浏览器；适合固定自建/本地模型。
2. **Meilin 设置透传**：用户在工作模式设置中选模型（免费模型 / 排队模型 / 自定义 Provider），Meilin 把 `{baseURL, model, key}` 发到 Bridge（仅 loopback 或 TLS），Bridge 以 `env` 传给 `query()`；需注意密钥仅本机传输、不写日志。
   - 免费模型：`OPENAI_BASE_URL=https://meilin.wurong.dpdns.org/api` 不可直接用（`/api/chat` 不是 `/chat/completions`）。两条路：
     - 在 Meilin Worker 增加一个 OpenAI 兼容入口 `/v1/chat/completions`（内部复用现有模型路由/Key/NIM 逻辑）；Bridge 设 `OPENAI_BASE_URL=https://meilin.wurong.dpdns.org/v1`。
     - 或 Bridge 端直接配置同一上游 URL/KEY（若该 Key 允许本机使用）。
   - 排队模型（NIM）：`OPENAI_BASE_URL=https://integrate.api.nvidia.com/v1`，`OPENAI_API_KEY=<nim-key>`，`OPENAI_MODEL=<NIM id>`；需确认 NIM 的 tool calling 与流式行为兼容 OpenClaude。
   - 自定义 Provider：直接 `baseURL/key/model`。
3. **OpenClaude 自身 profile**（`/provider` / `.openclaude-profile.json`）——适合 Bridge 专用配置，用户手动设置一次。

注意：OpenClaude 的上下文/工具协议与 Meilin 便宜模型可能存在兼容性差异（tool calls 格式、上下文长度、并发/限流）；建议在设置里提供「模型兼容性提示」，先用能力强的模型跑 OpenClaude 任务。

---

## 八、权限、安全与沙箱

1. **监听地址**：Bridge 默认仅 `127.0.0.1`；远程主机场景需用户显式配置绑定地址 + 防火墙，禁止直接暴露公网。
2. **鉴权**：Bearer Token（随机生成，Meilin 设置保存）；不信任 `Origin` 之外请求；每个请求校验 Token。
3. **工作目录限制**：Bridge 配置 `allowedCwdRoots`（如 `/root/workspace`、用户指定目录），创建 session 时拒绝越界 `cwd`。
4. **工具策略**：
   - 默认 `permissionMode: 'default'`；危险工具（Bash/Write/Edit/删除类）必须经 `permission_request` 弹窗确认。
   - 可通过 `disallowedTools` 禁用不需要的工具（如 `WebFetch`/`MCP`）；P0 可先只开放 `Bash/Read/Write/Edit/Glob/Grep`。
   - `canUseTool` 只读工具自动放行（Read/Glob/Grep），写/执行类走人工确认；也可在 Meilin 设置里选择「自动接受编辑」「仅计划模式」等。
5. **密钥安全**：Provider Key 不在 Bridge 日志/事件中输出；Meilin localStorage 中的 Key 透传时仅走本机/加密通道；更推荐 Bridge 侧配置。
6. **资源限制**：并发 session 上限（如 4）、单 turn 超时、输出上限、`maxTurns`（`QueryOptions` 可配 agents/limit）、abort 清理。
7. **MCP 配置**：OpenClaude 可能自动加载项目 `.mcp.json`；Bridge 应支持禁用/显式信任，避免在不受信目录执行 MCP 服务器。
8. **路径安全**：终端输出/文件内容仍按 Meilin 现有转义渲染（Markdown + HTML escape），不直接 innerHTML 注入。

---

## 九、分阶段实施计划

### Phase 0：验证 Spike（0.5~1 天）
- 在 openclaude 仓库执行 `bun install && bun run build`，确认 `dist/sdk.mjs` 生成；
- 写最小脚本：`query({prompt:'列出当前目录', options:{cwd:'/tmp/demo', env:{OPENCLAUDE_USE_OPENAI:'1', OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_MODEL}, permissionMode:'default'}})`，打印 SDKMessage 流；
- 验证真实 provider 工具调用（Bash/Read）与 `canUseTool`/`onPermissionRequest` 行为。
- 出口标准：能收到 thinking/text/tool_use/tool_result/result 事件。

### Phase 1：Bridge 服务（2~3 天）
- `bridge/server.mjs`：Token 鉴权、health、session、prompt SSE、permission、interrupt、close；`allowedCwdRoots`；日志脱敏。
- 事件映射与错误处理（超时/断流/abort/权限超时）。
- 出口标准：curl/脚本可完成一次带工具调用与权限确认的会话。

### Phase 2：Meilin 工作模式接入（2~3 天）
- 设置项：Bridge URL/Token/默认 cwd/权限模式/引擎选择/连接测试；
- `public/openclaude-client.js` + app.js 事件适配与渲染；
- 权限弹窗、停止按钮、错误提示、会话状态；保持原有 VFS 模式可用。
- 出口标准：工作模式中选择 OpenClaude 后，输入 "在当前目录创建 hello.txt" 可完成并显示工具调用/结果；拒绝权限时正确中止/反馈。

### Phase 3：Provider 与模型打通（1~2 天）
- Bridge provider 配置（环境变量/profile）；
- Meilin 设置→Bridge 的 provider 映射；如需免费/排队模型，评估 Worker `/v1/chat/completions` 兼容层或 Bridge 侧直连。
- 出口标准：至少 1 个自定义 Provider、1 个免费/排队模型完成带工具调用的完整会话（或明确标注兼容性边界）。

### Phase 4：加固、测试与文档（1~2 天）
- 安全：Token、cwd 白名单、工具策略、日志脱敏；错误与重连；
- 自动化测试：Bridge 单元/集成测试（mock SDK 驱动 + 真实 openclaude smoke）、jsdom 前端事件映射测试；
- 文档：设置说明、Bridge 启动/停止/远程部署、常见问题；
- 回归：聊天模式、本地 VFS 工作模式、富媒体、搜索插件、思考强度、联网开关均无回归。

---

## 十、验收标准（P0）

1. 工作模式可在「本地虚拟工作台」与「OpenClaude（Bridge）」之间切换，默认不破坏原模式。
2. Bridge 连接成功后，发送任务可流式显示 thinking/text/tool_call/tool_result/最终结果。
3. 权限弹窗正确拦截 Bash/写入类工具；允许后继续执行，拒绝后 agent 收到拒绝并继续/结束。
4. 点击停止/关闭页面能中断正在运行的 turn 并释放子进程。
5. `cwd` 限制、Token 鉴权生效（错误 Token 401，越界 cwd 403/400）。
6. 刷新后原聊天记录、工作模式 VFS/插件/富媒体功能不回归。
7. 现有 `test/smoke.cjs` 的已知基线问题不新增失败（当前基线：KaTeX CDN 在 jsdom 中未加载导致该项超时，与本次无关，建议另修）。

---

## 十一、风险与待确认问题

| 风险/问题 | 影响 | 缓解 |
|---|---|---|
| OpenClaude 依赖重、需 Bun 构建 / Node ≥24.22.1 | 用户环境可能不满足 | Bridge 文档明确前置；提供 npm 包 vs 源码构建两种路径；先环境探测 `/health` |
| Provider 兼容性（OpenAI 兼容层、NIM/免费模型工具调用格式） | 某些模型无法驱动 agent loop | Phase 3 先支持已验证的 Provider；UI 给出模型能力提示；保留切换回本地 VFS |
| Cloudflare 纯静态部署无本地进程 | 无法使用 OpenClaude 工作模式 | 明确定位为「本机/远程主机增强模式」；或后续做受限浏览器 VFS adapter |
| 权限与安全 | 真实 Shell/文件操作风险 | 默认仅 loopback + Token + cwd 白名单 + 人工确认 + 工具白名单 + 日志脱敏 |
| 事件流兼容（partial messages vs 整体 assistant message） | 渲染重复/漏事件 | 优先 `includePartialMessages: true`；按 message uuid/内容块去重；单测覆盖 |
| MCP/项目配置自动加载 | 不受信目录执行外部命令 | 关闭自动加载或仅信任配置；Bridge 配置显式 mcpServers |
| 并发/资源 | 多会话占用主机资源 | 会话上限、超时、`interrupt()`/`close()` 清理 |
| 版本漂移 | openclaude API 变更 | 锁定版本/tag；`bridge` 适配层隔离 SDK 事件结构 |

**待确认（实现前需与用户确认）**
1. 是否接受「本地/远程主机运行 Bridge」这一形态？（Cloudflare 纯静态部署无法直接运行 OpenClaude）
2. Bridge 是作为 meilin 仓库子目录 `bridge/`，还是独立仓库/独立包？
3. 工作模式是替换原 VFS 引擎，还是并存可切换？（推荐并存）
4. 默认开放哪些 OpenClaude 工具？是否允许 Bash/写文件？权限模式默认值？
5. Provider 由 Bridge 本地配置还是由 Meilin 设置透传？免费/排队模型是否必须支持？
6. 是否需要多用户/远程主机（非 loopback）支持，以及鉴权/TLS 要求？

---

## 十二、关键源码索引

**OpenClaude（`/root/workspace/github/openclaude/`）**
- `src/entrypoints/sdk.d.ts`：`QueryOptions`（L257+）、`Query`（L332+）、`query()`（L574+）、`unstable_v2_createSession`（L580+）
- `src/entrypoints/sdk/query.ts`：`query()` 实现、`canUseTool`/`onPermissionRequest`/`includePartialMessages` 处理
- `src/entrypoints/sdk/index.ts`：SDK barrel/初始化
- `src/QueryEngine.ts`：核心 agent loop
- `src/Tool.ts`、`src/tools.ts`、`src/tools/*`
- `src/grpc/server.ts`、`src/proto/openclaude.proto`、`scripts/start-grpc.ts`、`docs/grpc-server.md`（备选 headless gRPC 参考）
- `package.json`（build、exports、engines）、`bin/openclaude`、`README.md`（Provider 环境变量）

**Meilin（`/root/workspace/github/meilin/`）**
- `public/app.js`：`setMode`/`applyMode`/`currentMode`、`getWorkbenchTools`、`runWorkbenchTool`、`streamReply`、`fetchSSE`、`eventLog` 渲染、设置面板
- `public/workspace.js`：当前 VFS/终端命令实现
- `public/index.html`：工作模式 UI、弹窗、脚本加载顺序
- `public/style.css`：消息/工具卡片/弹窗/设置样式
- `index.js`：Worker API（`/api/chat`、`/api/models`、`/api/config`、`/api/net-proxy`、`/api/git-proxy`）
- `plugins/web-search-plugin.ts`、`public/system-plugins.js`（现有系统插件，OpenClaude 模式默认不注入）

---

## 十三、一句话结论

在 Meilin 仓库新增一个本地/主机侧的 **OpenClaude Bridge**（Node，引用 `@twigpine/openclaude/sdk` 或本地源码构建后的 `dist/sdk.mjs`），通过带 Token 的 HTTP+SSE 向浏览器工作模式暴露 OpenClaude 的 `query()` 会话（流式事件 + 权限确认 + 中断）；Meilin 负责设置/连接/渲染/权限弹窗，真实工具在主机执行。原浏览器 VFS 工作台保留，作为无 Bridge 时的离线模式。该方案能完整复用 OpenClaude 源码能力，且不破坏 Meilin 现有聊天、插件与富媒体功能。
