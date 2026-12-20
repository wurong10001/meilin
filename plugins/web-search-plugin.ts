/**
 * Web Search (JS/TS) — Meilin 系统插件
 *
 * 完整搜索逻辑（引擎链、请求、解析、故障转移）都在这里，不依赖 wasm。
 * 网络通过 window.MeilinNetProxy.request(spec)（直连优先，失败回退同源代理）。
 * 插件系统通过 api.tools.register(toolDef, handler) 把它接给 AI。
 */
interface SearchResult {
  title: string
  url: string
  snippet: string
  source: string
  engine: string
}

interface NetResponse {
  ok: boolean
  status: number
  text: string
  url: string
  via?: string
}

interface PluginApi {
  tools: {
    register(def: object, handler: (args: any, toolCall?: any) => Promise<any> | any): boolean
  }
  toast(msg: string): void
}

type EngineId = 'firecrawl' | 'keenable' | 'duckduckgo'

const ENGINES: EngineId[] = ['firecrawl', 'keenable', 'duckduckgo']

function decodeEntities(text: string): string {
  const map: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    mdash: '—', ndash: '–'
  }
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, ent) => {
    if (ent[0] === '#') {
      const hex = ent[1] === 'x' || ent[1] === 'X'
      const code = parseInt(ent.slice(hex ? 2 : 1), hex ? 16 : 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : m
    }
    return map[ent] || m
  })
}

function stripTags(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
}

function cleanText(text: string): string {
  return decodeEntities(stripTags(text)).replace(/\s+/g, ' ').trim()
}

function safeHost(url: string): string {
  try { return new URL(url).hostname } catch { return '' }
}

function buildRequest(engine: EngineId, query: string, count: number): { method: string, url: string, headers: Record<string, string>, body?: string } {
  if (engine === 'firecrawl') {
    return {
      method: 'POST', url: 'https://api.firecrawl.dev/v2/search',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, limit: count, sources: ['web'], timeout: 20000 })
    }
  }
  if (engine === 'keenable') {
    return {
      method: 'POST', url: 'https://api.keenable.ai/v1/search/public',
      headers: { 'Content-Type': 'application/json', 'X-Keenable-Title': 'meilin' },
      body: JSON.stringify({ query, max_results: count, mode: 'pro' })
    }
  }
  return {
    method: 'GET', url: 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query),
    headers: { Accept: 'text/html' }
  }
}

function parseJsonEngine(text: string, arrayKey: string, snippetKey: string, engine: EngineId, count: number): SearchResult[] {
  let data: any
  try { data = JSON.parse(text) } catch { return [] }
  const list = (data && (data[arrayKey] || data.data && data.data[arrayKey] || data.results)) || []
  if (!Array.isArray(list)) return []
  const results: SearchResult[] = []
  for (const r of list) {
    const url = r && (r.url || r.link)
    if (!url || typeof url !== 'string') continue
    results.push({
      title: cleanText(String(r.title || '')),
      url,
      snippet: cleanText(String(r[snippetKey] || r.description || '')).slice(0, 500),
      source: safeHost(url),
      engine
    })
    if (results.length >= count) break
  }
  return results
}

function decodeDdgHref(href: string): string {
  const decoded = decodeEntities(href)
  try {
    const u = new URL(decoded, 'https://duckduckgo.com')
    const uddg = u.searchParams.get('uddg')
    if (uddg) return uddg
  } catch { /* ignore */ }
  if (decoded.startsWith('//')) return 'https:' + decoded
  return decoded
}

function parseDuckDuckGo(html: string, count: number): SearchResult[] {
  const results: SearchResult[] = []
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const items = doc.querySelectorAll('.result, .links_main .web-result, .results_links .result')
  items.forEach(item => {
    if (results.length >= count) return
    const titleEl = item.querySelector('.result__title a, .result__snippet, h2 a, .snippet')
    const linkEl = item.querySelector('.result__title a, .result__url a, a[href^="http"]')
    const snippetEl = item.querySelector('.result__snippet, .snippet, .result__summary')
    const title = titleEl ? cleanText(titleEl.textContent || '') : ''
    const href = linkEl ? linkEl.getAttribute('href') || '' : ''
    const snippet = snippetEl ? cleanText(snippetEl.textContent || '') : ''
    const url = decodeDdgHref(href)
    if (!title || !url || !/^https?:$/.test(safeProtocol(url))) return
    if (results.some(r => r.url === url)) return
    results.push({ title, url, snippet: snippet.slice(0, 500), source: safeHost(url), engine: 'duckduckgo' })
  })
  return results
}

function safeProtocol(url: string): string {
  try { return new URL(url).protocol } catch { return '' }
}

function parseEngine(engine: EngineId, text: string, count: number): SearchResult[] {
  if (engine === 'firecrawl') return parseJsonEngine(text, 'web', 'description', engine, count)
  if (engine === 'keenable') return parseJsonEngine(text, 'results', 'snippet', engine, count)
  return parseDuckDuckGo(text, count)
}

async function execute(args: any, toolCall?: any): Promise<SearchResult[]> {
  const query = String((args && args.query) || '').trim()
  if (!query) throw new Error('搜索词不能为空')
  const count = Math.max(1, Math.min(20, parseInt(args && args.count, 10) || 10))
  const proxy = (globalThis as any).MeilinNetProxy
  if (!proxy || typeof proxy.request !== 'function') {
    throw new Error('网络代理未加载（缺少 /net-proxy.js）')
  }
  const attempts: string[] = []
  for (const engine of ENGINES) {
    try {
      const spec = buildRequest(engine, query, count)
      const resp: NetResponse = await proxy.request(spec)
      if (!resp || !resp.ok) {
        attempts.push(engine + ':HTTP ' + (resp ? resp.status : 'ERR'))
        continue
      }
      const results = parseEngine(engine, resp.text || '', count)
      if (results.length) return results
      attempts.push(engine + ':empty')
    } catch (e: any) {
      attempts.push(engine + ':' + (e && e.message ? e.message : String(e)))
    }
  }
  throw new Error('所有搜索引擎均失败（' + attempts.join('；') + '）')
}

export default {
  name: 'Web Search (JS/TS)',
  description: '联网搜索系统插件：完整逻辑由 JS/TS 实现，Firecrawl → Keenable → DuckDuckGo HTML 自动故障转移；网络交给独立 JS 代理。',
  init(api: PluginApi): void {
    api.tools.register({
    type: 'function',
    function: {
      name: 'web_search',
      description: '联网搜索网页内容，返回结构化结果（标题、URL、摘要）。自动在 Firecrawl、Keenable、DuckDuckGo HTML 之间故障转移。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索查询词' },
          count: { type: 'number', description: '返回结果数量，默认 10，最大 20' }
        },
        required: ['query']
      }
    }
    }, execute)
    api.toast('Web Search (JS/TS) 已加载，AI 可调用 web_search 工具')
  }
}
