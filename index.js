/**
 * meilin 服务器端 —— Cloudflare Worker 入口
 *
 * 【架构】
 *   用户浏览器（静态页）──→  CF Worker（/api/chat）──→  第三方 AI 域名
 *                            CF 只做流量代理，Key 只在这里
 *
 * 【环境变量】（在 CF 网页端：Worker → 设置 → 变量和机密 添加）
 *   URL    第三方 AI 域名（OpenAI 兼容），如 https://api.deepseek.com/v1
 *   KEY    令牌（API Key），类型选 Secret，保存后不可见
 *   MODEL  默认模型名（可选），如 deepseek-chat
 *
 * 【安全设计】
 *   1. KEY 只存在于服务端环境变量，前端代码、响应里都没有
 *      用户打开开发者工具（Network / Sources / Application）都看不到 Key
 *   2. /api/config 只回传「是否已配置」和默认模型名，绝不回传 Key 或域名
 *   3. /api/chat 校验同源：别的网站无法直接调你的接口白嫖
 *   4. 静态页由 CF Assets 托管，访问根目录只返回网页
 *
 * 【本地开发】
 *   把 key 放到 .dev.vars（不要提交）：
 *     URL="https://api.deepseek.com/v1"
 *     KEY="sk-..."
 *   然后 npx wrangler dev   或   node index.js
 */

const DEFAULT_BASE = 'https://api.deepseek.com/v1'
const NIM_BASE = 'https://integrate.api.nvidia.com/v1'

/** 排队模型渠道的固定模型列表（不自动调用 /api/models 获取）
 *  这些是排队模型：429 = 排队中；仅排队模型渠道可用。按模型名 A-Z 排序。 */
const NIM_MODELS = [
  'bigcode/starcoder2-15b',
  'google/gemma-3-12b-it',
  'google/gemma-3-4b-it',
  'minimaxai/minimax-m3.1-flash',
  'moonshotai/kimi-k3.1-pro',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3.5-bolt-e4b',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'poolside/laguna-xs-2.1',
  'qwen/qwen4-35b-a3b',
  'stepfun-ai/step-5-preview',
  'thinkingmachines/inkling-2-mini',
  'thinkingmachines/inkling-2-small',
  'z-ai/glm-5.3-flash'
]

/** 模型参数配置（上下文窗口、思考支持等），供前端或服务端参考 */
// thinking_effort：该模型实际支持的思考强度档位，前端据此动态渲染滑条标签。
// 未声明的模型由前端按模型名推断（推理模型用 none/low/high/max，其余用 off/low/medium/high）。
const MODEL_PARAMS = {
  'poolside/laguna-xs-2.1': { context_window: 262144, max_output_tokens: 8192, supports_thinking: false, supports_tools: false, model_type: 'coding', thinking_effort: ['off'] },
  'moonshotai/kimi-k3.1-pro': { context_window: 1048576, max_output_tokens: 8192, supports_thinking: true, supports_tools: true, model_type: 'vlm', thinking_effort: ['off', 'low', 'medium', 'high'] },
  'qwen/qwen4-35b-a3b': { context_window: 1048576, max_output_tokens: 8192, supports_thinking: true, supports_tools: true, model_type: 'vlm', thinking_effort: ['off', 'low', 'medium', 'high'] },
  // DeepSeek 系（含免费兜底模型）使用 none/low/high/max 这套推理档位
  'deepseek-v4.1-flash-1214-free': { context_window: 128000, max_output_tokens: 8192, supports_thinking: true, supports_tools: true, thinking_effort: ['none', 'low', 'high', 'max'] }
}

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  })
}

/** 从环境变量读配置 */
function getConfig(env) {
  env = env || {}
  return {
    apiBase: (env.URL || DEFAULT_BASE).replace(/\/+$/, ''),
    apiKey: env.KEY || '',
    model: env.MODEL || 'deepseek-chat',
    // 排队模型渠道：读取 .env / 环境变量里的 nim-key（也兼容 NIM_KEY）
    nimBase: NIM_BASE,
    nimKey: env['nim-key'] || env.NIM_KEY || env.nim_key || ''
  }
}

/** 同源校验：防止别的网站直接调 /api/chat 盗用你的 Key */
function isSameOrigin(request) {
  const origin = request.headers.get('Origin')
  if (!origin) return true // 非浏览器请求放行
  try {
    return new URL(origin).host === new URL(request.url).host
  } catch {
    return false
  }
}

async function apiChat(request, cfg) {
  if (!cfg.apiKey && !cfg.nimKey) {
    return json(500, {
      error: { message: '服务器还没配置 KEY：Cloudflare → Worker → 设置 → 变量和机密 → 添加 URL 和 KEY。' }
    })
  }

  let payload
  try {
    payload = await request.json()
  } catch {
    return json(400, { error: { message: '请求体不是合法 JSON' } })
  }

  const messages = Array.isArray(payload?.messages) ? payload.messages : []
  if (!messages.length) {
    return json(400, { error: { message: 'messages 不能为空' } })
  }
  // 渠道判定：显式 channel='nim'，或模型命中排队模型固定列表，或模型名匹配已知 NIM 提供商前缀
  const modelName = payload?.model || ''
  const nimModel = modelName.startsWith('nim:') ? modelName.slice(4) : modelName
  const isNim = payload?.channel === 'nim'
    || NIM_MODELS.includes(nimModel)
    || /^(nvidia\/|moonshotai\/|google\/|qwen\/|minimaxai\/|z-ai\/|stepfun-ai\/|thinkingmachines\/|bigcode\/|poolside\/)/.test(nimModel)
  if (isNim && !cfg.nimKey) {
    return json(500, { error: { message: '服务器还没配置排队模型 KEY：请在 .env 或 Worker 变量里添加 nim-key。' } })
  }
  if (!isNim && !cfg.apiKey) {
    return json(500, { error: { message: '服务器还没配置 KEY：Cloudflare → Worker → 设置 → 变量和机密 → 添加 URL 和 KEY。' } })
  }

  const body = {
    model: isNim ? (nimModel || NIM_MODELS[0]) : (payload.model || cfg.model),
    messages,
    temperature: typeof payload.temperature === 'number' ? payload.temperature : 0.7,
    stream: true
  }
  if (payload.max_tokens) body.max_tokens = payload.max_tokens
  // 思考强度透传给普通与 NIM 渠道；无效值不传，避免严格校验的上游报 400
  const EFFORTS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  if (EFFORTS.includes(payload.thinking_effort)) body.thinking_effort = payload.thinking_effort
  // 工具调用透传（工作模式需要）：透传 tools 和 tool_choice
  if (Array.isArray(payload.tools) && payload.tools.length) {
    body.tools = payload.tools
    if (payload.tool_choice) body.tool_choice = payload.tool_choice
  }

  const base = isNim ? cfg.nimBase : cfg.apiBase
  const key = isNim ? cfg.nimKey : cfg.apiKey
  let upstream
  try {
    // CF 代理转发到第三方 AI 域名
    upstream = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify(body)
    })
  } catch (e) {
    return json(502, { error: { message: '连不上上游 AI 接口：' + (e?.message || e) } })
  }

  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '')
    if (upstream.status === 429) {
      return json(429, { error: { message: '上游限流（429），正在自动排队重试' + (text ? '：' + text.slice(0, 200) : '') } })
    }
    return json(upstream.status || 502, {
      error: { message: `上游接口返回 ${upstream.status}：${text.slice(0, 300)}` }
    })
  }

  // 直接透传上游 SSE 流（上游自己会发 data: [DONE]）
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform'
    }
  })
}

/** 已知的免费 DeepSeek 模型（作为上游 /models 返回为空或受限时的兜底） */
const KNOWN_FREE_MODELS = [
  'deepseek-v4.1-flash-1214-free'
]

async function apiModels(cfg) {
  if (!cfg.apiKey) return json(500, { error: { message: '服务器没配 KEY' } })
  let r
  try {
    r = await fetch(`${cfg.apiBase}/models`, {
      headers: { Authorization: `Bearer ${cfg.apiKey}` }
    })
  } catch {
    return json(502, { error: { message: '连不上上游接口' } })
  }
  const text = await r.text().catch(() => '')
  let data = {}
  try {
    data = JSON.parse(text)
  } catch {}
  // 上游返回 401/403（需认证）或返回空列表时，都回退到已知免费模型
  if (!r.ok || (data.data || data.models || []).length === 0) {
    return json(200, { data: KNOWN_FREE_MODELS, efforts: {} })
  }
  const raw = data.data || data.models || []
  const models = raw.map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean)
  // 保留上游模型声明的思考强度档位，供前端动态渲染滑条标签。
  // 兼容字符串数组与对象数组两种上游格式；未声明能力的模型留空，由前端按名称推断。
  const efforts = {}
  raw.forEach((m) => {
    if (!m || typeof m === 'string') return
    const id = m.id
    if (!id) return
    const eff = m.thinking_effort || m.reasoning_effort ||
      (m.capabilities && (m.capabilities.thinking_effort || m.capabilities.reasoning_effort)) ||
      (m.metadata && (m.metadata.thinking_effort || m.metadata.reasoning_effort))
    if (eff) efforts[id] = Array.isArray(eff) ? eff : [eff]
  })
  return json(200, { data: models.length ? models : KNOWN_FREE_MODELS, efforts })
}

/** 只回传非敏感信息：模型名 + 是否已配好服务端 Key + 排队模型列表 + 模型参数 */
function apiConfig(cfg) {
  return json(200, {
    model: cfg.model,
    hasKey: !!cfg.apiKey,
    nimHasKey: !!cfg.nimKey,
    nimModels: NIM_MODELS,
    modelParams: MODEL_PARAMS
  })
}

const DEFAULT_GIT_HOSTS = 'github.com,gitee.com,gitlab.com,codeberg.org'

/** Git smart HTTP 代理（isomorphic-git 的 corsProxy 指向这里）
 *  URL 形如：/api/git-proxy/github.com/owner/repo.git/info/refs?service=git-upload-pack
 *  只允许白名单主机，且仅同源调用，避免变成开放代理。 */
async function apiGitProxy(request, env) {
  if (!isSameOrigin(request)) return json(403, { error: { message: '禁止跨站调用' } })
  const url = new URL(request.url)
  const prefix = '/api/git-proxy/'
  const rest = url.pathname.slice(prefix.length)
  if (!rest) return json(400, { error: { message: '缺少 Git 目标路径' } })
  let target
  try {
    target = new URL('https://' + rest + url.search)
  } catch {
    return json(400, { error: { message: '无效的 Git 代理地址' } })
  }
  const isLocal = /^(localhost|127\.0\.0\.1)$/i.test(target.hostname)
  if (isLocal) target.protocol = 'http:'
  if (target.protocol !== 'https:' && !(isLocal && target.protocol === 'http:')) {
    return json(400, { error: { message: '只支持 https 目标（本机自测允许 localhost）' } })
  }
  const hosts = String(env?.GIT_HOSTS || DEFAULT_GIT_HOSTS)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  if (!hosts.includes(target.hostname.toLowerCase())) {
    return json(403, { error: { message: '不允许代理的主机：' + target.hostname } })
  }
  const headers = {}
  for (const name of ['accept', 'content-type', 'git-protocol', 'authorization', 'user-agent']) {
    const v = request.headers.get(name)
    if (v) headers[name] = v
  }
  let body
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    body = await request.arrayBuffer()
  }
  let upstream
  try {
    upstream = await fetch(target.toString(), {
      method: request.method,
      headers,
      body,
      redirect: 'follow'
    })
  } catch (e) {
    return json(502, { error: { message: '连不上 Git 服务器：' + (e?.message || e) } })
  }
  const outHeaders = new Headers()
  const ct = upstream.headers.get('content-type')
  if (ct) outHeaders.set('Content-Type', ct)
  outHeaders.set('Cache-Control', 'no-store')
  return new Response(upstream.body, { status: upstream.status, headers: outHeaders })
}

/** 通用网络代理（无主机限制，供 MoonBit 搜索等插件/工具使用）
 *  URL 形如：/api/net-proxy/https://www.bing.com/search?q=...
 *  仅同源调用，防止变成开放代理。 */
async function apiNetProxy(request, env) {
  if (!isSameOrigin(request)) return json(403, { error: { message: '禁止跨站调用' } })
  const url = new URL(request.url)
  const prefix = '/api/net-proxy/'
  const rest = url.pathname.slice(prefix.length)
  if (!rest) return json(400, { error: { message: '缺少目标 URL' } })
  let target
  try {
    // rest 可能包含路径和查询字符串，直接拼接
    target = new URL(rest + url.search)
  } catch {
    return json(400, { error: { message: '无效的目标 URL' } })
  }
  // 只允许 http/https
  if (!['http:', 'https:'].includes(target.protocol)) {
    return json(400, { error: { message: '只支持 http/https 目标' } })
  }
  const headers = {}
  for (const name of ['accept', 'content-type', 'authorization', 'user-agent', 'cookie', 'x-keenable-title']) {
    const v = request.headers.get(name)
    if (v) headers[name] = v
  }
  let body
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    body = await request.arrayBuffer()
  }
  let upstream
  try {
    upstream = await fetch(target.toString(), {
      method: request.method,
      headers,
      body,
      redirect: 'follow'
    })
  } catch (e) {
    return json(502, { error: { message: '连不上目标服务器：' + (e?.message || e) } })
  }
  const outHeaders = new Headers()
  const ct = upstream.headers.get('content-type')
  if (ct) outHeaders.set('Content-Type', ct)
  outHeaders.set('Cache-Control', 'no-store')
  outHeaders.set('Access-Control-Allow-Origin', '*')
  return new Response(upstream.body, { status: upstream.status, headers: outHeaders })
}

const handler = {
  async fetch(request, env) {
    const url = new URL(request.url)
    const cfg = getConfig(env)

    if (url.pathname === '/api/chat') {
      if (request.method !== 'POST') return json(405, { error: { message: '只支持 POST' } })
      if (!isSameOrigin(request)) return json(403, { error: { message: '禁止跨站调用' } })
      return apiChat(request, cfg)
    }
    if (url.pathname === '/api/models' && request.method === 'GET') return apiModels(cfg)
    if (url.pathname === '/api/config' && request.method === 'GET') return apiConfig(cfg)
    if (url.pathname.startsWith('/api/net-proxy/') && (request.method === 'GET' || request.method === 'POST')) {
      return apiNetProxy(request, env)
    }
    if (url.pathname.startsWith('/api/git-proxy/') && (request.method === 'GET' || request.method === 'POST')) {
      return apiGitProxy(request, env)
    }
    if (url.pathname.startsWith('/api/ssh-tcp')) {
      // CF Worker：cloudflare:sockets 的 connect() 出站 TCP（只能连公网地址）。
      // 探测请求（普通 GET）返回 426 提示需要 WebSocket 升级。
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return json(426, { error: { message: '需要 WebSocket 升级才能使用 /api/ssh-tcp' } })
      }
      const host = url.searchParams.get('host')
      const port = parseInt(url.searchParams.get('port') || '22', 10)
      if (!host || !port || port < 1 || port > 65535) {
        return json(400, { error: { message: '缺少或非法的 host/port 参数' } })
      }
      // 动态导入：本地 node 环境没有 cloudflare:sockets 模块，不能写成静态 import
      const { connect } = await import('cloudflare:sockets')
      const pair = new WebSocketPair()
      const [client, server] = Object.values(pair)
      server.accept()
      // 出站 TCP；connect() 禁止连 CF IP / localhost / 私网 IP，失败时关 WS
      const upstream = connect({ hostname: host, port }, { allowHalfOpen: true })
      const opened = Promise.race([
        upstream.opened,
        new Promise((_, reject) => setTimeout(() => reject(new Error('upstream connect timeout')), 10000)),
      ])
      opened.then(
        () => {},
        () => { try { server.close(1011, 'upstream connect failed') } catch (e) {} },
      )
      // WS → TCP
      server.addEventListener('message', async (ev) => {
        try {
          const writer = upstream.writable.getWriter()
          await writer.write(new Uint8Array(ev.data))
          writer.releaseLock()
        } catch (e) { try { server.close() } catch (e) {} }
      })
      // TCP → WS
      ;(async () => {
        try {
          const reader = upstream.readable.getReader()
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            server.send(value)
          }
        } catch (e) {}
        try { server.close() } catch (e) {}
      })()
      const closeUpstream = () => { try { upstream.close() } catch (e) {} }
      server.addEventListener('close', closeUpstream)
      server.addEventListener('error', closeUpstream)
      return new Response(null, { status: 101, webSocket: client })
    }
    if (url.pathname.startsWith('/api/codespace-ssh')) {
      // 连接 GitHub Codespace 需要 dev-tunnels SDK 与原始 TCP 流，仅本地 node 服务器支持。
      return json(501, { error: { message: '此环境不支持 Codespace SSH 中继：需要 dev-tunnels 隧道连接（仅本地 node 服务器可用）' } })
    }
    if (url.pathname.startsWith('/api/')) return json(404, { error: { message: 'Not Found' } })

    // 其他路径：返回静态网页（CF Assets 托管）
    if (env?.ASSETS?.fetch) return env.ASSETS.fetch(request)
    return new Response('Not Found', { status: 404 })
  }
}

export default handler

/* ================= 本地开发：零依赖 Node 服务器 ================= */
/*   node index.js  →  http://localhost:3000                           */
/*   用环境变量传入：URL=... KEY=... node index.js                     */
/*   CF 部署时这段不执行（Worker 里没有 node:http）。                   */
if (typeof process !== 'undefined' && process.versions?.node && !globalThis.CF_WORKER) {
  const http = await import('node:http')
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  const PUBLIC = path.join(__dirname, 'public')

  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
  }

  /* 读取本地 .env / .dev.vars（支持带连字符的变量名，如 nim-key） */
  function readEnvFile(file) {
    const out = {}
    try {
      const src = fs.readFileSync(file, 'utf8')
      for (const raw of src.split(/\r?\n/)) {
        const line = raw.trim()
        if (!line || line.startsWith('#')) continue
        const eq = line.indexOf('=')
        if (eq <= 0) continue
        const key = line.slice(0, eq).trim()
        let val = line.slice(eq + 1).trim()
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1)
        }
        if (key) out[key] = val
      }
    } catch {}
    return out
  }
  const dotEnv = Object.assign(
    {},
    readEnvFile(path.join(__dirname, '.dev.vars')),
    readEnvFile(path.join(__dirname, '.env'))
  )
  const pickEnv = (name) => {
    if (process.env[name] !== undefined && process.env[name] !== '') return process.env[name]
    return dotEnv[name] !== undefined ? dotEnv[name] : undefined
  }

  const env = {
    URL: pickEnv('URL'),
    KEY: pickEnv('KEY'),
    MODEL: pickEnv('MODEL'),
    'nim-key': pickEnv('nim-key') || pickEnv('NIM_KEY') || pickEnv('nim_key'),
    GIT_HOSTS: pickEnv('GIT_HOSTS') || (DEFAULT_GIT_HOSTS + ',localhost,127.0.0.1')
  }
  const cfg = getConfig(env)
  const PORT = parseInt(process.env.PORT || '3000', 10)

  /* ---------------- /api/ssh-tcp：WebSocket → TCP 中继 ----------------
   * 浏览器不能发起原始 TCP，SSH 协议字节经 WS 二进制帧透传。
   * 仅本地开发服务器提供（CF Workers 无 net.connect）。 */
  const nodeNet = await import('node:net')
  const cryptoLib = await import('node:crypto')

  function wsRelay(req, socket) {
    const url = new URL(req.url, 'http://localhost')
    const host = url.searchParams.get('host')
    const port = parseInt(url.searchParams.get('port') || '22', 10)
    if (!host || !port || port <= 0 || port > 65535) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    // TCP 连接成功后再回 101，避免先握手再连不上时客户端误判
    const upstream = nodeNet.connect(port, host, () => {
      const accept = cryptoLib.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + accept + '\r\n' +
        '\r\n'
      )
    })
    let upstreamClosed = false
    function closeAll() {
      try { upstream.destroy() } catch (e) {}
      try { socket.destroy() } catch (e) {}
    }
    upstream.on('error', (e) => {
      try {
        socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      } catch (e2) {}
      closeAll()
    })
    upstream.on('close', () => {
      upstreamClosed = true
      sendWsFrame(socket, 0x08, Buffer.alloc(0)) // 主动发 close 帧
      setTimeout(() => { try { socket.destroy() } catch (e) {} }, 200)
    })
    // TCP → WS（不加掩码，opcode 2 二进制）
    upstream.on('data', (chunk) => {
      if (!socket.writable) return
      sendWsFrame(socket, 0x02, chunk)
    })

    // WS → TCP：解析客户端帧（必须去掩码）
    let fragBuffer = Buffer.alloc(0)
    socket.on('data', (buf) => {
      try {
        fragBuffer = Buffer.concat([fragBuffer, buf])
        for (;;) {
          if (fragBuffer.length < 2) return
          const b0 = fragBuffer[0]
          const fin = (b0 & 0x80) !== 0
          const opcode = b0 & 0x0f
          const masked = (fragBuffer[1] & 0x80) !== 0
          let len = fragBuffer[1] & 0x7f
          let off = 2
          if (len === 126) {
            if (fragBuffer.length < 4) return
            len = fragBuffer.readUInt16BE(2)
            off = 4
          } else if (len === 127) {
            if (fragBuffer.length < 10) return
            const hi = fragBuffer.readUInt32BE(2)
            const lo = fragBuffer.readUInt32BE(6)
            len = hi * 0x100000000 + lo
            off = 10
          }
          const maskLen = masked ? 4 : 0
          if (fragBuffer.length < off + maskLen + len) return
          let payload = fragBuffer.subarray(off + maskLen, off + maskLen + len)
          if (masked) {
            const mask = fragBuffer.subarray(off, off + 4)
            payload = Buffer.from(payload) // 复制，避免改到原缓冲
            for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
          }
          fragBuffer = fragBuffer.subarray(off + maskLen + len)
          if (opcode === 0x08) { // close
            closeAll()
            return
          }
          if (opcode === 0x09) { // ping → pong
            sendWsFrame(socket, 0x0a, payload)
            continue
          }
          if (opcode === 0x01 || opcode === 0x02 || opcode === 0x00) {
            if (payload.length && !upstreamClosed) upstream.write(payload)
            continue
          }
          // 忽略其他控制帧
        }
      } catch (e) {
        closeAll()
      }
    })
    socket.on('error', closeAll)
    socket.on('close', closeAll)
  }

  function sendWsFrame(socket, opcode, payload) {
    const len = payload.length
    let header = Buffer.alloc(2)
    header[0] = 0x80 | opcode
    if (len < 126) {
      header[1] = len
    } else if (len < 0x10000) {
      header = Buffer.concat([header, Buffer.alloc(2)])
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.concat([header, Buffer.alloc(8)])
      header[1] = 127
      header.writeUInt32BE(Math.floor(len / 0x100000000), 2)
      header.writeUInt32BE(len % 0x100000000, 6)
    }
    socket.write(Buffer.concat([header, payload]))
  }

  http
    .createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost')
      // Codespace SSH 中继：dev-tunnels SDK 连接 + gRPC StartSSHServer + 流透传
      if (url.pathname === '/api/codespace-ssh' && req.headers.upgrade === 'websocket') {
        // 非静态导入：CF Worker 构建不会打包这个仅 node 使用的本地模块
        const relayModule = await import('.' + '/codespace-relay.cjs').catch(() => null)
        // CJS 模块经 ESM 动态 import 时导出挂在 .default 上
        const relay = relayModule?.default || relayModule
        if (!relay?.codespaceSshRelay) {
          req.socket.write('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n')
          req.socket.destroy()
          return
        }
        relay.codespaceSshRelay(req, req.socket)
        return
      }
      // SSH 中继：WebSocket 升级或探测（普通 GET → 426 提示升级）
      if (url.pathname.startsWith('/api/ssh-tcp')) {
        if (req.headers.upgrade === 'websocket') {
          wsRelay(req, req.socket)
          return
        }
        res.writeHead(426, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: { message: '需要 WebSocket 升级才能使用 /api/ssh-tcp' } }))
        return
      }
      if (url.pathname.startsWith('/api/')) {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const init = { method: req.method, headers: req.headers }
        if (chunks.length) init.body = Buffer.concat(chunks)
        // 用真实 Host 头构造 URL，保证同源校验在本地也正确
        const base = 'http://' + (req.headers.host || 'localhost:' + PORT)
        const r = await handler.fetch(new Request(base + req.url, init), env)
        const head = Object.fromEntries(r.headers.entries())
        head['Access-Control-Allow-Origin'] = '*'
        res.writeHead(r.status, head)
        res.end(Buffer.from(await r.arrayBuffer()))
        return
      }
      let p = decodeURIComponent(url.pathname)
      if (p === '/') p = '/index.html'
      const file = path.join(PUBLIC, path.normalize(p).replace(/^(\.\.[\/\\])+/, ''))
      fs.stat(file, (err, st) => {
        if (err || !st.isFile()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('404 Not Found')
          return
        }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' })
        fs.createReadStream(file).pipe(res)
      })
    })
    .listen(PORT, () => {
      console.log('meilin 本地服务：http://localhost:' + PORT)
      console.log('  上游：' + cfg.apiBase + '/chat/completions')
      console.log('  KEY ：' + (cfg.apiKey ? '已配置（' + cfg.apiKey.slice(0, 4) + '…）' : '未配置（用 URL=... KEY=... 启动）'))
      console.log('  排队模型 ：' + cfg.nimBase + '/chat/completions（' + (cfg.nimKey ? '已配置 nim-key' : '未配置 nim-key') + '）')
    })
}
