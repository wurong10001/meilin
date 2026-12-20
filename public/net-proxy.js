/*!
 * net-proxy.js —— 独立的 JS 网络代理（供 MoonBit 插件逻辑调用）
 *
 * 搜索请求「直连优先」：由用户浏览器直接请求目标接口（使用用户自己的网络环境）；
 * 仅在直连失败时（跨域/CORS、网络错误）才回退到同源 /api/net-proxy/ 转发。
 *
 * 对外接口保持不变：
 *   window.MeilinNetProxy.request(spec) -> Promise<{ ok, status, text, url, via }>
 *   spec = { method, url, headers, body }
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
    // 1) 直连优先：直接使用用户浏览器网络环境
    try {
      var res = await fetchWithTimeout(spec.url, init)
      return { ok: res.ok, status: res.status, text: await res.text(), url: spec.url, via: 'direct' }
    } catch (e) {
      lastError = e
    }
    // 2) 回退同源代理（处理 CORS 限制 / 直连不可达）
    try {
      var pres = await fetchWithTimeout(PROXY_PREFIX + spec.url, init)
      return { ok: pres.ok, status: pres.status, text: await pres.text(), url: spec.url, via: 'proxy' }
    } catch (e) {
      lastError = e
    }
    throw lastError || new Error('网络请求失败')
  }

  root.MeilinNetProxy = { request: request }
})(typeof globalThis !== 'undefined' ? globalThis : this)
