/*!
 * netcurl.js —— libcurl 风格 wasm 网络库的 JS host 适配层
 *
 * 加载 /wasm/netcurl.wasm，提供 wasm 导入的 meilin_netcurl.* host 函数：
 *   meilin_http_setopt(handle, option, ptr, len) -> code
 *   meilin_http_request(handle) -> code
 *   meilin_http_getinfo(handle, info, ptr) -> value
 *   meilin_http_cleanup(handle)
 *
 * 请求数据由 JS 写入 wasm 线性内存（通过 alloc + memory），host 侧读回并调用
 * window.MeilinNetProxy.request(spec)（直连优先，失败回退代理）。
 *
 * 对外（兼容 libcurl 习惯 + 一个便捷高层函数）：
 *   window.NetCurl.init() -> Promise<curl API>
 *   window.NetCurl.request(spec) -> Promise<{ok,status,text,url,via}>
 */
(function (root) {
  'use strict'

  var WASM_URL = '/wasm/netcurl.wasm'

  // 与 moonbit/netcurl/curl.mbt 保持一致
  var CURLOPT = {
    URL: 10002,
    POSTFIELDS: 10015,
    HTTPHEADER: 10023,
    CUSTOMREQUEST: 10036,
    TIMEOUT_MS: 155
  }
  var CURLINFO = {
    RESPONSE_CODE: 0x200002,
    BODY_SIZE: 0x300001,
    BODY_PTR: 0x300002,
    EFFECTIVE_URL: 0x300003
  }

  var encoder = new TextEncoder()
  var decoder = new TextDecoder()
  var instance = null
  var api = null

  // 每个 handle 的选项与响应
  var handles = Object.create(null)

  function readMem(ptr, len) {
    var buf = new Uint8Array(instance.exports.memory.buffer, ptr, len)
    return decoder.decode(buf)
  }
  function writeMem(ptr, bytes) {
    new Uint8Array(instance.exports.memory.buffer, ptr, bytes.length).set(bytes)
  }
  function strToMem(str) {
    var bytes = encoder.encode(str)
    var ptr = instance.exports.alloc(bytes.length + 1)
    writeMem(ptr, bytes)
    return ptr
  }
  function memToStr(ptr, len) {
    return len > 0 ? readMem(ptr, len) : ''
  }

  function host() {
    return {
      meilin_http_init: function (handle) {
        handles[handle] = {}
      },
      meilin_http_setopt: function (handle, option, ptr, len) {
        var h = handles[handle]
        if (!h) return 1
        var value = memToStr(ptr, len)
        if (option === CURLOPT.URL) h.url = value
        else if (option === CURLOPT.POSTFIELDS) h.body = value
        else if (option === CURLOPT.CUSTOMREQUEST) h.method = value
        else if (option === CURLOPT.HTTPHEADER) {
          try { h.headers = JSON.parse(value) } catch (e) { h.headers = {} }
        } else if (option === CURLOPT.TIMEOUT_MS) {
          h.timeout = parseInt(value, 10) || 30000
        } else {
          return 2
        }
        return 0
      },

      meilin_http_request: function (handle) {
        var h = handles[handle]
        if (!h || !h.url) return 3
        // 异步：发起 fetch，结果先放在 handle 上，perform 返回后由 getinfo 读取
        h.promise = (function () {
          var proxy = root.MeilinNetProxy
          if (!proxy || typeof proxy.request !== 'function') {
            throw new Error('网络代理未加载（缺少 /net-proxy.js）')
          }
          return proxy.request({
            method: h.method || 'GET',
            url: h.url,
            headers: h.headers || {},
            body: h.body || undefined
          })
        })().then(function (resp) {
          h.response = resp
          return 0
        }, function (e) {
          h.error = String((e && e.message) || e)
          return 6
        })
        h.statusCode = 0 // performing
        return 0
      },

      meilin_http_getinfo: function (handle, info, ptr) {
        var h = handles[handle]
        if (!h) return 0
        if (info === CURLINFO.RESPONSE_CODE) {
          return h.response ? h.response.status : 0
        }
        if (info === CURLINFO.BODY_SIZE) {
          var body = h.response && typeof h.response.text === 'string' ? h.response.text : ''
          h._bodyBytes = encoder.encode(body)
          return h._bodyBytes.length
        }
        if (info === CURLINFO.BODY_PTR) {
          if (h._bodyBytes) writeMem(ptr, h._bodyBytes)
          return 0
        }
        if (info === CURLINFO.EFFECTIVE_URL) {
          return 0
        }
        return 0
      },

      meilin_http_cleanup: function (handle) {
        delete handles[handle]
      }
    }
  }

  async function init() {
    if (instance) return api
    var res = await fetch(WASM_URL)
    if (!res.ok) throw new Error('netcurl.wasm 加载失败（HTTP ' + res.status + '）')
    var buf = await res.arrayBuffer()
    var imports = { meilin_netcurl: host() }
    var mod = await WebAssembly.instantiate(buf, imports)
    instance = mod.instance || mod
    api = instance.exports
    return api
  }

  /** 高层便捷函数：用 libcurl wasm API 执行一次请求 */
  async function request(spec) {
    var ex = await init()
    var handle = ex.curl_easy_init()
    try {
      var urlPtr = strToMem(String(spec.url || ''))
      ex.curl_easy_setopt(handle, CURLOPT.URL, urlPtr, encoder.encode(String(spec.url || '')).length)
      if (spec.method && spec.method !== 'GET') {
        var mPtr = strToMem(spec.method)
        ex.curl_easy_setopt(handle, CURLOPT.CUSTOMREQUEST, mPtr, encoder.encode(spec.method).length)
      }
      if (spec.body != null) {
        var bodyStr = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body)
        var bPtr = strToMem(bodyStr)
        ex.curl_easy_setopt(handle, CURLOPT.POSTFIELDS, bPtr, encoder.encode(bodyStr).length)
      }
      if (spec.headers && Object.keys(spec.headers).length) {
        var hStr = JSON.stringify(spec.headers)
        var hPtr = strToMem(hStr)
        ex.curl_easy_setopt(handle, CURLOPT.HTTPHEADER, hPtr, encoder.encode(hStr).length)
      }
      var performCode = ex.curl_easy_perform(handle)
      if (performCode !== 0) throw new Error('curl_easy_perform 失败：code ' + performCode)
      // 等待异步 host 请求完成
      var code = await handles[handle].promise
      if (code !== 0) throw new Error('请求失败：' + decoder.decode(ex.curl_easy_strerror(code)))
      var status = ex.curl_easy_getinfo(handle, CURLINFO.RESPONSE_CODE, 0)
      var size = ex.curl_easy_getinfo(handle, CURLINFO.BODY_SIZE, 0)
      var bodyPtr = ex.alloc(size + 1)
      ex.curl_easy_getinfo(handle, CURLINFO.BODY_PTR, bodyPtr)
      var text = size > 0 ? readMem(bodyPtr, size) : ''
      var resp = handles[handle].response
      return { ok: resp.ok, status: status, text: text, url: spec.url, via: resp.via }
    } finally {
      ex.curl_easy_cleanup(handle)
    }
  }

  root.NetCurl = {
    init: init,
    request: request,
    CURLOPT: CURLOPT,
    CURLINFO: CURLINFO
  }
})(typeof globalThis !== 'undefined' ? globalThis : this)
