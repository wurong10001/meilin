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
const MODEL_PARAMS = {
  'poolside/laguna-xs-2.1': { context_window: 262144, max_output_tokens: 8192, supports_thinking: false, supports_tools: false, model_type: 'coding' },
  'moonshotai/kimi-k3.1-pro': { context_window: 1048576, max_output_tokens: 8192, supports_thinking: true, supports_tools: true, model_type: 'vlm' },
  'qwen/qwen4-35b-a3b': { context_window: 1048576, max_output_tokens: 8192, supports_thinking: true, supports_tools: true, model_type: 'vlm' }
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
  const isNim = payload?.channel === 'nim'
    || NIM_MODELS.includes(modelName)
    || /^(nvidia\/|moonshotai\/|google\/|qwen\/|minimaxai\/|z-ai\/|stepfun-ai\/|thinkingmachines\/|bigcode\/|poolside\/)/.test(modelName)
  if (isNim && !cfg.nimKey) {
    return json(500, { error: { message: '服务器还没配置排队模型 KEY：请在 .env 或 Worker 变量里添加 nim-key。' } })
  }
  if (!isNim && !cfg.apiKey) {
    return json(500, { error: { message: '服务器还没配置 KEY：Cloudflare → Worker → 设置 → 变量和机密 → 添加 URL 和 KEY。' } })
  }

  const body = {
    model: payload.model || (isNim ? NIM_MODELS[0] : cfg.model),
    messages,
    temperature: typeof payload.temperature === 'number' ? payload.temperature : 0.7,
    stream: true
  }
  if (payload.max_tokens) body.max_tokens = payload.max_tokens
  // 思考强度透传（前端与上游字段名一致；无效值不传，避免严格校验的上游报 400）
  // NIM 渠道上游不认这个自定义字段，跳过
  if (!isNim) {
    const EFFORTS = ['off', 'low', 'medium', 'high']
    if (EFFORTS.includes(payload.thinking_effort)) body.thinking_effort = payload.thinking_effort
  }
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
      return json(429, { error: { message: '模型排队中（429），请稍后重试' + (text ? '：' + text.slice(0, 200) : '') } })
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
    return json(200, { data: KNOWN_FREE_MODELS })
  }
  const models = (data.data || data.models || [])
    .map((m) => (typeof m === 'string' ? m : m.id))
    .filter(Boolean)
  return json(200, { data: models.length ? models : KNOWN_FREE_MODELS })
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

/** 统一搜索 API（Worker 端：Firecrawl keyless → Keenable → 本地兜底） */
async function apiSearch(request, env) {
  if (!isSameOrigin(request)) return json(403, { error: { message: '禁止跨站调用' } })
  let payload
  try {
    payload = await request.json()
  } catch {
    return json(400, { error: { message: '请求体不是合法 JSON' } })
  }
  const query = (payload?.query || '').trim()
  const count = Math.max(1, Math.min(20, parseInt(payload?.count, 10) || 10))
  if (!query) return json(400, { error: { message: '搜索词不能为空' } })

  // 内存级冷却（生产环境建议绑定 KV：SEARCH_KV）
  const cooldown = {}

  function isCooledDown(key) {
    const until = cooldown[key]
    return !until || Date.now() >= until
  }
  function setCooldown(key, seconds) {
    cooldown[key] = Date.now() + seconds * 1000
  }

  async function searchFirecrawl(query, count) {
    const r = await fetch('https://api.firecrawl.dev/v2/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, limit: count, sources: ['web'], timeout: 25000 })
    })
    if (!r.ok) { const t = await r.text(); throw new Error('Firecrawl ' + r.status + ': ' + t.slice(0, 200)) }
    const data = await r.json()
    if (!data?.success) throw new Error('Firecrawl error: ' + (data?.error || 'unknown'))
    return (data.data?.web || []).map(r => ({
      title: r.title, url: r.url, snippet: r.description, source: new URL(r.url).hostname, engine: 'firecrawl'
    })).filter(x => x.url)
  }

  async function searchKeenable(query, count) {
    const r = await fetch('https://api.keenable.ai/v1/search/public', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Keenable-Title': 'meilin' },
      body: JSON.stringify({ query, max_results: count, mode: 'pro' })
    })
    if (!r.ok) { const t = await r.text(); throw new Error('Keenable ' + r.status + ': ' + t.slice(0, 200)) }
    const data = await r.json()
    if (data.error) throw new Error(data.message)
    return (data.results || []).map(r => ({
      title: r.title, url: r.url, snippet: r.snippet, source: new URL(r.url).hostname, engine: 'keenable'
    })).filter(x => x.url)
  }

  async function searchLocal(query, count) {
    const url = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query)
    const r = await fetch('https://corsproxy.io/?' + encodeURIComponent(url), { headers: { 'Accept': 'text/html' } })
    if (!r.ok) throw new Error('Local proxy ' + r.status)
    const html = await r.text()
    // 使用正则解析，避免 DOMParser（Worker 环境可能不支持）
    const results = []
    const regex = /<a[^>]*class="result__snippet"[^>]*href="([^"]*)"[^>]*>([^<]+)<\/a>/g
    let match
    while ((match = regex.exec(html)) && results.length < 20) {
      const [, url, snippet] = match
      results.push({ title: snippet.slice(0, 80), url: match[1], snippet: snippet, source: new URL(match[1]).hostname, engine: 'local' })
    }
    // 备用：更宽泛的正则
    if (!results.length) {
      const regex2 = /<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([^<]+)<\/a>/g
      let match2
      while ((match2 = regex2.exec(html)) && results.length < 10) {
        const [, url, title] = match2
        if (!/duckduckgo\.com/.test(url)) results.push({ title, url, snippet: '', source: new URL(url).hostname, engine: 'local' })
      }
    }
    return results.slice(0, 10).map(r => ({ ...r, engine: 'local' }))
  }

  const engines = [
    { name: 'firecrawl', fn: () => searchFirecrawl(payload.query, count) },
    { name: 'keenable', fn: () => searchKeenable(payload.query, count) },
    { name: 'local', fn: () => searchLocal(payload.query, count) }
  ]

  for (const { name, fn } of engines) {
    // 检查冷却
    const until = cooldown[name]
    if (until && Date.now() < until) continue

    try {
      const res = await fn()
      if (res && res.length) {
        return json(200, { results: res, engine: name, attempts: [] })
      }
    } catch (e) {
      const isQuota = /rate|limit|quota|429/i.test(e?.message || '')
      if (isQuota) {
        // 冷却 45 分钟
        cooldown[name] = Date.now() + 45 * 60 * 1000
      }
      continue
    }
  }

  return json(503, { error: { message: '所有搜索引擎均失败' } })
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
    if (url.pathname === '/api/search' && request.method === 'POST') return apiSearch(request, env)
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
      console.log('  排队模型 ：' + cfg.nimBase + '/chat/completions（' + (cfg.nimKey ? '已配置 nim-key' : '未配置 nim-key') + '）')
    })
}
