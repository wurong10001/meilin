/*!
 * net-proxy.js —— 独立的 JS 网络代理（供 MoonBit / 插件逻辑调用）
 *
 * MoonBit wasm 只做搜索逻辑（请求构造、响应解析），不直接访问网络；
 * 本模块只负责把请求描述 { method, url, headers, body } 通过同源 /api/net-proxy/
 * 转发出去（绕过浏览器 CORS），失败时回退直连 cORS 支持的服务。
 *
 * 对外：window.MeilinNetProxy.request(spec) -> Promise<{ ok, status, text, url, via }>
 */
(function (root) {
  'use strict'

  var PROXY_PREFIX = '/api/net-proxy/'
  var TIMEOUT_MS = 30000

  function fetchWithTimeout(url, init) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
    var timer = ctrl ? setTimeout(function () { ctrl.abort() }, TIMEOUT_MS) : null
    var opts = Object.assign({}, init)
    if (ctrl) opts.signal = ctrl.signal
    return fetch(url, opts).then(function (res) {
      if (timer) clearTimeout(timer)
      return res
    }, function (err) {
      if (timer) clearTimeout(timer)
      throw err
    })
  }

  async function request(spec) {
    spec = spec || {}
    var method = String(spec.method || 'GET').toUpperCase()
    var headers = spec.headers || {}
    var init = { method: method, headers: headers }
    if (method !== 'GET' && method !== 'HEAD' && spec.body != null) init.body = spec.body

    var lastError = null
    // 1) 同源代理：/api/net-proxy/<url>
    try {
      var pres = await fetchWithTimeout(PROXY_PREFIX + spec.url, init)
      if (pres.ok || pres.status < 500) {
        return { ok: pres.ok, status: pres.status, text: await pres.text(), url: spec.url, via: 'proxy' }
      }
      lastError = new Error('net-proxy HTTP ' + pres.status)
    } catch (e) {
      lastError = e
    }
    // 2) 回退直连（Firecrawl / Keenable 等支持 CORS 的接口）
    try {
      var res = await fetchWithTimeout(spec.url, init)
      return { ok: res.ok, status: res.status, text: await res.text(), url: spec.url, via: 'direct' }
    } catch (e) {
      lastError = e
    }
    throw lastError || new Error('网络请求失败')
  }

  root.MeilinNetProxy = { request: request }
})(typeof globalThis !== 'undefined' ? globalThis : this)
