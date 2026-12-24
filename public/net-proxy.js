/*!
 * net-proxy.js —— 独立的 JS 网络代理（供 MoonBit 插件逻辑调用）
 *
 * 请求由用户浏览器直接发出（使用用户自己的网络环境），不做同源代理回退。
 *
 * 对外接口：
 *   window.MeilinNetProxy.request(spec) -> Promise<{ ok, status, text, url, via }>
 *   spec = { method, url, headers, body }
 */
(function (root) {
  'use strict'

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

    var res = await fetchWithTimeout(spec.url, init)
    return { ok: res.ok, status: res.status, text: await res.text(), url: spec.url, via: 'direct' }
  }

  root.MeilinNetProxy = { request: request }
})(typeof globalThis !== 'undefined' ? globalThis : this)
