/*!
 * netcurl.js —— libcurl 风格 wasm 网络库的 JS host 适配层
 *
 * 加载 /wasm/netcurl.wasm，实现 wasm 导入的 meilin_netcurl.* host 函数：
 *   meilin_http_init(handle)
 *   meilin_http_setopt(handle, option, ptr, len) -> code
 *   meilin_http_request(handle) -> code
 *   meilin_http_getinfo(handle, info, ptr) -> code
 *   meilin_http_cleanup(handle)
 *
 * 常量与 moonbit/netcurl/curl.mbt 保持一致。
 * getinfo 采用「host 往 wasm 内存写小端整数」协议：
 *   RESPONSE_CODE  -> ptr 处写 4 字节状态码
 *   BODY_SIZE      -> ptr 处写 4 字节正文长度（UTF-8 字节数）
 *   BODY_PTR       -> ptr 处写 4 字节正文指针（host 用 alloc 分配并写入正文）
 *   EFFECTIVE_URL  -> ptr 处写 4 字节 URL 字符串指针
 *
 * 对外：
 *   window.NetCurl.init() -> Promise<api>
 *   window.NetCurl.request(spec) -> Promise<{ok,status,text,url,via}>
 */
(function (root) {
  'use strict'

  var WASM_URL = '/wasm/netcurl.wasm'
  var TIMEOUT_MS = 30000

  // 与 moonbit/netcurl/curl.mbt 中的 pub const 一致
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

  var api = null
  var handles = {}

  function view() { return new DataView(api.memory.buffer) }
  function readI32(ptr) { return view().getInt32(ptr, true) }
  function writeI32(ptr, value) { view().setInt32(ptr, value, true) }

  function writeMem(ptr, bytes) {
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
  }
  function readMem(ptr, len) {
    return decoder.decode(new Uint8Array(api.memory.buffer, ptr, len))
  }
  function strToMem(str) {
    var bytes = encoder.encode(str || '')
    var ptr = api.alloc(bytes.length || 1)
    writeMem(ptr, bytes)
    return ptr
  }

  function hostFuncs() {
    return {
      meilin_http_init: function (handle) {
        handles[handle] = { status: null, body: '', via: null, promise: null }
      },
      meilin_http_setopt: function (handle, option, ptr, len) {
        var h = handles[handle]
        if (!h) return 1
        var val = readMem(ptr, len)
        if (option === CURLOPT.URL) h.url = val
        else if (option === CURLOPT.POSTFIELDS) h.body = val
        else if (option === CURLOPT.CUSTOMREQUEST) h.method = val
        else if (option === CURLOPT.HTTPHEADER) {
          try { h.headers = JSON.parse(val) } catch (e) { h.headers = {} }
        } else if (option === CURLOPT.TIMEOUT_MS) {
          h.timeout = parseInt(val, 10) || TIMEOUT_MS
        } else {
          return 2
        }
        return 0
      },
      meilin_http_request: function (handle) {
        var h = handles[handle]
        if (!h || !h.url) return 3
        h.promise = proxyRequest(h)
        h.promise.catch(function () {})
        return 0
      },
      meilin_http_getinfo: function (handle, info, ptr) {
        var h = handles[handle]
        if (!h) return 1
        if (info === CURLINFO.RESPONSE_CODE) {
          writeI32(ptr, h.status || 0)
          return 0
        }
        if (info === CURLINFO.BODY_SIZE) {
          var bytes = h._bodyBytes || (h.body ? encoder.encode(h.body) : null)
          writeI32(ptr, bytes ? bytes.length : 0)
          return 0
        }
        if (info === CURLINFO.BODY_PTR) {
          var bodyBytes = h._bodyBytes || (h.body ? encoder.encode(h.body) : null)
          if (!bodyBytes) { writeI32(ptr, 0); return 0 }
          var bodyPtr = api.alloc(bodyBytes.length)
          writeMem(bodyPtr, bodyBytes)
          writeI32(ptr, bodyPtr)
          return 0
        }
        if (info === CURLINFO.EFFECTIVE_URL) {
          writeI32(ptr, strToMem(h.url || ''))
          return 0
        }
        return 0
      },
      meilin_http_cleanup: function (handle) {
        delete handles[handle]
      }
    }
  }

  function proxyRequest(h) {
    var proxy = root.MeilinNetProxy
    if (!proxy || typeof proxy.request !== 'function') {
      h.status = 0
      h.body = '网络代理未加载（缺少 /net-proxy.js）'
      return Promise.reject(new Error(h.body))
    }
    return proxy.request({
      method: h.method || 'GET',
      url: h.url,
      headers: h.headers || {},
      body: h.body !== undefined ? h.body : undefined
    }).then(function (resp) {
      h.status = resp.status
      h.body = resp.text || ''
      h.via = resp.via || 'direct'
    }, function (err) {
      h.status = 0
      h.body = '请求失败：' + (err && err.message ? err.message : String(err))
    })
  }

  function init() {
    if (api) return Promise.resolve(api)
    return fetch(WASM_URL).then(function (res) {
      if (!res.ok) throw new Error('netcurl.wasm 加载失败（HTTP ' + res.status + '）')
      return res.arrayBuffer()
    }).then(function (buf) {
      return WebAssembly.instantiate(buf, { meilin_netcurl: hostFuncs() })
    }).then(function (result) {
      var inst = result.instance || result
      api = inst.exports
      return api
    })
  }

  function request(spec) {
    return init().then(function () {
      var handle = api.curl_easy_init()
      if (!handles[handle]) handles[handle] = { status: null, body: '', via: null, promise: null }
      try {
        var urlPtr = strToMem(spec.url || '')
        api.curl_easy_setopt(handle, CURLOPT.URL, urlPtr, encoder.encode(spec.url || '').length)
        if (spec.method && spec.method !== 'GET') {
          var mPtr = strToMem(spec.method)
          api.curl_easy_setopt(handle, CURLOPT.CUSTOMREQUEST, mPtr, encoder.encode(spec.method).length)
        }
        if (spec.body != null) {
          var bodyStr = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body)
          var bPtr = strToMem(bodyStr)
          api.curl_easy_setopt(handle, CURLOPT.POSTFIELDS, bPtr, encoder.encode(bodyStr).length)
        }
        if (spec.headers && Object.keys(spec.headers).length) {
          var hStr = JSON.stringify(spec.headers)
          var hPtr = strToMem(hStr)
          api.curl_easy_setopt(handle, CURLOPT.HTTPHEADER, hPtr, encoder.encode(hStr).length)
        }
        var pc = api.curl_easy_perform(handle)
        if (pc !== 0) throw new Error('curl_easy_perform 失败：code ' + pc)
        var h = handles[handle]
        if (!h || !h.promise) throw new Error('handle 未就绪')
        return h.promise.then(function () {
          var stPtr = api.alloc(4)
          api.curl_easy_getinfo(handle, CURLINFO.RESPONSE_CODE, stPtr)
          var status = readI32(stPtr)
          var sizePtr = api.alloc(4)
          api.curl_easy_getinfo(handle, CURLINFO.BODY_SIZE, sizePtr)
          var size = readI32(sizePtr)
          var text = ''
          if (size > 0) {
            var bpPtr = api.alloc(4)
            api.curl_easy_getinfo(handle, CURLINFO.BODY_PTR, bpPtr)
            var bodyPtr = readI32(bpPtr)
            if (bodyPtr > 0) text = readMem(bodyPtr, size)
          }
          api.curl_easy_cleanup(handle)
          return { ok: status >= 200 && status < 400, status: status, text: text, url: spec.url, via: h.via || 'direct' }
        })
      } catch (e) {
        api.curl_easy_cleanup(handle)
        throw e
      }
    })
  }

  root.NetCurl = {
    init: init,
    request: request,
    get curl() { return api },
    CURLOPT: CURLOPT,
    CURLINFO: CURLINFO
  }
})(typeof globalThis !== 'undefined' ? globalThis : this)
