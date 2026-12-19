/*!
 * search.js —— 多引擎联网搜索（Firecrawl keyless → Keenable → local 兜底）
 * 借鉴 ModSearch 架构：引擎链 + 自动故障转移 + 冷却 + 统一输出契约
 * 零依赖、可直接 <script> 引入、Worker 同构可用
 */

(function (root) {
  'use strict';

  var DEFAULT_COUNT = 10;
  var MAX_COUNT = 20;
  var TIMEOUT_MS = 25000;

  // 引擎配置（按优先级排序）
  var ENGINES = [
    {
      name: 'firecrawl',
      search: searchFirecrawl,
      fetch: fetchFirecrawl,
      cooldownKey: 'cooldown:firecrawl',
      weight: 1
    },
    {
      name: 'keenable',
      search: searchKeenable,
      fetch: null,
      cooldownKey: 'cooldown:keenable',
      weight: 2
    },
    {
      name: 'local',
      search: searchLocal,
      fetch: fetchLocal,
      cooldownKey: null,
      weight: 3
    }
  ];

  // 冷却状态（Worker 环境可换成 KV，浏览器用 localStorage）
  var cooldownStore = (typeof localStorage !== 'undefined') ? localStorage : { getItem: function() {}, setItem: function() {}, removeItem: function() {} };

  function safeHost(url) {
    try { return new URL(url).hostname || '' } catch (e) { return '' }
  }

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

  function now() { return Date.now() }

  function isCooledDown(engine) {
    if (!engine.cooldownKey) return true;
    var v = cooldownStore.getItem(engine.cooldownKey);
    if (!v) return true;
    var cd = JSON.parse(v);
    return now() >= cd.until;
  }

  function setCooldown(engine, seconds) {
    if (!engine.cooldownKey) return;
    var until = now() + seconds * 1000;
    cooldownStore.setItem(engine.cooldownKey, JSON.stringify({ until: until }));
  }

  function clearCooldown(engine) {
    if (engine.cooldownKey) cooldownStore.removeItem(engine.cooldownKey);
  }

  function safeHost(url) {
    try { return new URL(url).hostname || '' } catch (e) { return '' }
  }

  // 统一输出契约
  function normalizeResults(raw, engineName) {
    if (!raw || !raw.length) return [];
    return raw.map(function (r, i) {
      return {
        title: r.title || '',
        url: r.url || '',
        snippet: r.snippet || r.description || '',
        source: r.source || safeHost(r.url),
        engine: engineName,
        position: r.position || i + 1
      };
    }).filter(function (r) { return r.url; });
  }

  // ===== Firecrawl 引擎 =====
  async function searchFirecrawl(query, count) {
    var base = 'https://api.firecrawl.dev';
    var data = await fetchJson(base + '/v2/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: query, limit: count, sources: ['web'], timeout: 20000 })
    }, TIMEOUT_MS);

    if (!data || data.success === false) {
      var err = new Error('Firecrawl error: ' + ((data && data.error) || 'unknown'));
      if (data && data.error && /rate|limit|quota|429/i.test(String(data.error))) {
        err.name = 'QuotaExceededError';
      }
      throw err;
    }
    var web = (data && data.data && data.data.web) || [];
    return normalizeResults(web.map(function (r) {
      return { title: r.title, url: r.url, snippet: r.description, source: safeHost(r.url), position: r.position };
    }), 'firecrawl');
  }

  async function fetchFirecrawl(url) {
    var base = 'https://api.firecrawl.dev';
    var data = await fetchJson(base + '/v2/scrape', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url, formats: ['markdown'], timeout: 35000 })
    }, TIMEOUT_MS + 10000);
    if (!data || data.success === false) throw new Error('Firecrawl scrape error');
    return data.data && data.data.markdown || '';
  }

  // ===== Keenable 引擎 =====
  async function searchKeenable(query, count) {
    var data = await fetchJson('https://api.keenable.ai/v1/search/public', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Keenable-Title': 'meilin'
      },
      body: JSON.stringify({ query: query, max_results: count, mode: 'pro' })
    }, TIMEOUT_MS);

    if (data.error) {
      var err = new Error('Keenable error: ' + data.message);
      if (data.code === 'rate_limit_exceeded' || data.status === 429) {
        err.name = 'QuotaExceededError';
      }
      throw err;
    }
    return normalizeResults((data.results || []).map(function (r) {
      return { title: r.title, url: r.url, snippet: r.snippet, source: safeHost(r.url) };
    }), 'keenable');
  }

  // ===== Local 引擎（DuckDuckGo HTML 兜底） =====
  async function searchLocal(query, count) {
    var url = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
    var res = await fetch('https://corsproxy.io/?' + encodeURIComponent(url), { headers: { 'Accept': 'text/html' } });
    if (!res.ok) throw new Error('Local search proxy failed: ' + res.status);
    var html = await res.text();
    return parseLocalResults(html, count);
  }

  function parseLocalResults(html, limit) {
    var doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    var maxResults = Math.max(0, Math.min(20, Math.floor(Number(limit) || 10)));
    var results = [];
    var items = doc.querySelectorAll('.result, .links_main .web-result, .results_links .result');
    Array.prototype.forEach.call(items, function (item) {
      if (results.length >= maxResults) return;
      var titleEl = item.querySelector('.result__title a, .result__snippet, h2 a');
      var linkEl = item.querySelector('.result__title a, .result__url a, a[href^="http"]');
      var snippetEl = item.querySelector('.result__snippet, .snippet');
      var title = titleEl ? titleEl.textContent.replace(/\s+/g, ' ').trim() : '';
      var href = linkEl ? linkEl.getAttribute('href') : '';
      var snippet = snippetEl ? snippetEl.textContent.replace(/\s+/g, ' ').trim() : '';
      if (!title || !href) return;
      try { href = new URL(href, location.href).href; if (!/^https?:$/.test(new URL(href).protocol)) return } catch (e) { return }
      if (results.some(function (r) { return r.url === href })) return;
      results.push({ title: title, url: href, snippet: snippet, source: safeHost(href) });
    });
    return normalizeResults(results, 'local');
  }

  async function fetchLocal(url) {
    // 简单的页面抓取
    var res = await fetch('https://corsproxy.io/?' + encodeURIComponent(url), { headers: { 'Accept': 'text/html' } });
    if (!res.ok) throw new Error('Local fetch failed: ' + res.status);
    var html = await res.text();
    var doc = new DOMParser().parseFromString(html, 'text/html');
    // 简单提取正文
    var body = doc.body ? doc.body.innerText : '';
    return body.slice(0, 50000);
  }

  // ===== 引擎链路由 =====
  async function searchWithFailover(query, count, options) {
    options = options || {};
    var preferred = options.engine; // 可选：指定引擎
    var lastError = null;
    var attempts = [];

    var chain = preferred
      ? ENGINES.filter(function (e) { return e.name === preferred; })
      : ENGINES.filter(function (e) { return isCooledDown(e); }).sort(function (a, b) { return a.weight - b.weight; });

    if (!chain.length) {
      // 所有都在冷却，按权重排序强制尝试
      chain = ENGINES.slice().sort(function (a, b) { return a.weight - b.weight; });
    }

    for (var i = 0; i < chain.length; i++) {
      var engine = chain[i];
      try {
        var results = await engine.search(query, count);
        if (results && results.length) {
          clearCooldown(engine);
          return { results: results, engine: engine.name, attempts: attempts };
        }
      } catch (e) {
        lastError = e;
        attempts.push({ engine: engine.name, error: e.message, name: e.name });
        if (e.name === 'QuotaExceededError') {
          setCooldown(engine, 45 * 60); // 45 分钟冷却
        }
        // 继续下一个引擎
      }
    }
    throw lastError || new Error('所有搜索引擎均失败');
  }

  // 统一输出契约
  function toContext(results, maxChars) {
    maxChars = maxChars || 4000;
    var lines = (results || []).map(function (r, i) {
      return (i + 1) + '. ' + (r.title || r.url) + '\n   ' + r.url + '\n   ' + (r.snippet || '');
    });
    var out = lines.join('\n');
    return out.length > maxChars ? out.slice(0, maxChars) + '\n…（已截断）' : out;
  }

  var api = {
    search: function (query, count, options) {
      var limit = Math.max(1, Math.min(20, parseInt(count, 10) || 10));
      return searchWithFailover(query, limit, options);
    },
    fetchPage: function (url) {
      // 优先用 Firecrawl 抓取
      return fetchFirecrawl(url).catch(function () { return fetchLocal(url); });
    },
    toContext: toContext,
    getEngineStatus: function () {
      return ENGINES.map(function (e) { return { name: e.name, cooledDown: isCooledDown(e) }; });
    },
    version: '2.0.0'
  };

  root.WebSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);