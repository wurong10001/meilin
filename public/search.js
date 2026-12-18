/*!
 * search.js —— 纯前端联网搜索（零依赖 / 无 Worker 代理 / 直接放进 HTML 即可）
 *
 * 借鉴 ModSearch 的免费 keyless 搜索核心：Firecrawl v2 search。
 * Firecrawl keyless 每月 1000 次免费额度，无需 API Key、无需注册。
 * 已实测：其 API 支持 CORS（access-control-allow-origin: *），浏览器可直连。
 *
 * 用法：
 *   <script src="/search.js"></script>
 *   await window.WebSearch.search('Python 教程', 5)
 *
 * 对外接口（挂到 globalThis.WebSearch）：
 *   search(query, count)        -> Promise<[{title, url, snippet, source}]>
 *   fetchPage(url)              -> Promise<markdown 文本>（Firecrawl scrape，可选）
 *   setEndpoint(base)           -> 自定义 Firecrawl base URL（默认官方）
 *   setKey(key)                 -> 可选：填 Firecrawl API Key 提升额度
 */

(function (root) {
  'use strict';

  var DEFAULT_BASE = 'https://api.firecrawl.dev';
  var baseUrl = DEFAULT_BASE;
  var apiKey = '';          // keyless 模式为空；填了则走 Bearer
  var DEFAULT_COUNT = 10;
  var MAX_COUNT = 20;
  var TIMEOUT_MS = 20000;

  function safeHost(url) {
    try { return new URL(url).hostname || '' } catch (e) { return '' }
  }

  /** 带超时的 fetch（AbortController） */
  function fetchJson(url, opts, timeoutMs) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = null;
    if (ctrl) {
      timer = setTimeout(function () { ctrl.abort() }, timeoutMs || TIMEOUT_MS);
      opts = Object.assign({}, opts, { signal: ctrl.signal });
    }
    return fetch(url, opts).then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res.ok) {
        return res.text().catch(function () { return '' }).then(function (t) {
          throw new Error('HTTP ' + res.status + (t ? '：' + String(t).slice(0, 160) : ''));
        });
      }
      return res.json();
    }, function (e) {
      if (timer) clearTimeout(timer);
      throw e;
    });
  }

  function authHeaders() {
    var h = { 'Content-Type': 'application/json' };
    if (apiKey) h['Authorization'] = 'Bearer ' + apiKey;
    return h;
  }

  /**
   * 联网搜索。返回统一结构：[{title, url, snippet, source}]
   */
  async function search(query, count) {
    query = String(query == null ? '' : query).trim();
    if (!query) throw new Error('搜索词不能为空');
    var limit = Math.max(1, Math.min(MAX_COUNT, parseInt(count, 10) || DEFAULT_COUNT));

    var data = await fetchJson(baseUrl.replace(/\/+$/, '') + '/v2/search', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ query: query, limit: limit, sources: ['web'], timeout: TIMEOUT_MS })
    }, TIMEOUT_MS);

    if (!data || data.success === false) {
      throw new Error('搜索失败：' + ((data && data.error) || '未知错误'));
    }
    var web = (data && data.data && data.data.web) || [];
    return web.map(function (r) {
      return {
        title: r.title || '',
        url: r.url || '',
        snippet: r.description || '',
        source: safeHost(r.url),
        position: r.position || 0
      };
    }).filter(function (r) { return r.url; });
  }

  /**
   * 抓取单个网页正文（Firecrawl scrape，云端会渲染 JS）。
   * 返回 markdown 文本。
   */
  async function fetchPage(url) {
    url = String(url || '').trim();
    if (!url) throw new Error('URL 不能为空');
    try { var u = new URL(url); if (!/^https?:$/.test(u.protocol)) throw new Error('x') }
    catch (e) { throw new Error('URL 无效或协议不支持') }

    var data = await fetchJson(baseUrl.replace(/\/+$/, '') + '/v2/scrape', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ url: url, formats: ['markdown'], timeout: TIMEOUT_MS })
    }, TIMEOUT_MS + 10000);

    if (!data || data.success === false) {
      throw new Error('抓取失败：' + ((data && data.error) || '未知错误'));
    }
    return (data && data.data && data.data.markdown) || '';
  }

  /** 把结果格式化成给模型看的纯文本 */
  function toContext(results, maxChars) {
    maxChars = maxChars || 4000;
    var lines = (results || []).map(function (r, i) {
      return (i + 1) + '. ' + (r.title || r.url) + '\n   ' + r.url + '\n   ' + (r.snippet || '');
    });
    var out = lines.join('\n');
    return out.length > maxChars ? out.slice(0, maxChars) + '\n…（已截断）' : out;
  }

  var api = {
    search: search,
    fetchPage: fetchPage,
    toContext: toContext,
    setEndpoint: function (base) { baseUrl = String(base || DEFAULT_BASE) },
    setKey: function (k) { apiKey = String(k || '') },
    version: '1.0.0'
  };

  root.WebSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
