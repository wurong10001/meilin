({
  name: "Web Search (MoonBit)",
  description: "系统插件（翻译/兼容层）：加载 /wasm/search.wasm 插件本体，注册其导出的 AI 工具，并通过独立 JS 网络代理完成请求。",
  init: function (api) {
    var WASM_URL = '/wasm/search.wasm'
    var wasmExports = null
    var wasmLoading = null
    var decoder = new TextDecoder()
    var encoder = new TextEncoder()

    function loadWasm() {
      if (wasmExports) return Promise.resolve(wasmExports)
      if (wasmLoading) return wasmLoading
      wasmLoading = fetch(WASM_URL).then(function (res) {
        if (!res.ok) throw new Error('search.wasm 加载失败（HTTP ' + res.status + '）')
        return res.arrayBuffer()
      }).then(function (buf) {
        return WebAssembly.instantiate(buf, {})
      }).then(function (mod) {
        wasmExports = mod.instance ? mod.instance.exports : mod.exports
        return wasmExports
      })
      return wasmLoading
    }

    function readWasmString(ex, ptr) {
      var len = new Int32Array(ex.memory.buffer, ptr - 4, 1)[0]
      return decoder.decode(new Uint8Array(ex.memory.buffer, ptr, len))
    }

    function allocString(ex, str) {
      var bytes = encoder.encode(str)
      var ptr = ex.alloc(bytes.length || 1)
      new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes)
      return ptr
    }

    async function driveTool(ex, toolName, args) {
      var proxy = window.MeilinNetProxy
      if (!proxy || typeof proxy.request !== 'function') {
        throw new Error('网络代理未加载（缺少 /net-proxy.js）')
      }
      var env = JSON.parse(readWasmString(
        ex,
        ex.plugin_call_begin(allocString(ex, toolName), allocString(ex, JSON.stringify(args || {})))
      ))
      var safety = 0
      while (env && env.type === 'http') {
        if (++safety > 10) throw new Error('搜索状态机循环次数超限')
        var resp
        try {
          resp = await proxy.request(env.request)
        } catch (e) {
          resp = { ok: false, status: 0, text: String((e && e.message) || e) }
        }
        var status = resp && typeof resp.status === 'number' ? resp.status : (resp && resp.ok ? 200 : 0)
        var body = resp && typeof resp.text === 'string' ? resp.text : ''
        env = JSON.parse(readWasmString(ex, ex.plugin_call_feed(status, allocString(ex, body))))
      }
      if (env && env.type === 'result') return env.results
      throw new Error((env && env.message) || '搜索失败')
    }

    loadWasm().then(function (ex) {
      var manifest = JSON.parse(readWasmString(ex, ex.plugin_manifest()))
      var tools = manifest.tools || []
      tools.forEach(function (toolDef) {
        var name = toolDef && toolDef.function && toolDef.function.name
        if (!name) return
        api.tools.register(toolDef, function (args, toolCall) {
          return driveTool(ex, name, args)
        })
      })
      api.toast((manifest.name || 'Web Search') + ' 已加载，AI 可调用 web_search 工具')
    }).catch(function (e) {
      api.toast('Web Search 加载失败：' + ((e && e.message) || e))
    })
  }
})
