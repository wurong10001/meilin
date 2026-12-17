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
    model: env.MODEL || 'deepseek-chat'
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
  if (!cfg.apiKey) {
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

  const body = {
    model: payload.model || cfg.model,
    messages,
    temperature: typeof payload.temperature === 'number' ? payload.temperature : 0.7,
    stream: true
  }
  if (payload.max_tokens) body.max_tokens = payload.max_tokens
  // 思考强度透传（前端与上游字段名一致；无效值不传，避免严格校验的上游报 400）
  const EFFORTS = ['off', 'low', 'medium', 'high']
  if (EFFORTS.includes(payload.thinking_effort)) body.thinking_effort = payload.thinking_effort
  // 工具调用透传（工作模式需要）：透传 tools 和 tool_choice
  if (Array.isArray(payload.tools) && payload.tools.length) {
    body.tools = payload.tools
    if (payload.tool_choice) body.tool_choice = payload.tool_choice
  }

  let upstream
  try {
    // CF 代理转发到第三方 AI 域名
    upstream = await fetch(`${cfg.apiBase}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify(body)
    })
  } catch (e) {
    return json(502, { error: { message: '连不上上游 AI 接口：' + (e?.message || e) } })
  }

  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '')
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
  if (!r.ok) return json(r.status, data)
  return json(200, {
    data: (data.data || data.models || [])
      .map((m) => (typeof m === 'string' ? m : m.id))
      .filter(Boolean)
  })
}

/** 只回传非敏感信息：模型名 + 是否已配好服务端 Key */
function apiConfig(cfg) {
  return json(200, { model: cfg.model, hasKey: !!cfg.apiKey })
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

/** 通用网络代理（无主机限制，供 bing_search 等工具使用）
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
  for (const name of ['accept', 'content-type', 'authorization', 'user-agent', 'cookie']) {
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

  const env = {
    URL: process.env.URL,
    KEY: process.env.KEY,
    MODEL: process.env.MODEL,
    GIT_HOSTS: process.env.GIT_HOSTS || (DEFAULT_GIT_HOSTS + ',localhost,127.0.0.1')
  }
  const cfg = getConfig(env)
  const PORT = parseInt(process.env.PORT || '3000', 10)

  http
    .createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost')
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
    })
}
