/**
 * ssh.js —— 浏览器侧 SSH 客户端宿主层
 *
 * 【架构】
 *   终端命令（workspace.js 的 ssh）
 *     → 加载 /wasm/ssh.wasm（MoonBit 实现的完整 SSH2 协议栈：
 *        curve25519-sha256 + ed25519 验签 + chacha20-poly1305 + 密码认证 + exec）
 *     → 通过 WebSocket 连接 /api/ssh-tcp 中继（query 携带目标 host/port）
 *     → ws 收到的字节喂给 wasm（ssh_feed），wasm 要发的字节（ssh_out）经 ws 发出
 *     → 通道数据（ssh_data）实时回显到终端
 *
 * 【传输限制】
 *   浏览器不能发起原始 TCP，必须依赖服务端中继：
 *     - 本地 node 开发服务器（node index.js）实现了 /api/ssh-tcp 的 WS→TCP 转发
 *     - Cloudflare Worker 环境没有 net.connect，该端点会返回明确错误
 *   Codespace 连接需要 dev-tunnels 中继，后续再接入（传输层与协议层解耦）。
 *
 * 暴露：
 *   window.MeilinSSH.exec({ host, port, user, password, command, onOut, signal })
 *     → Promise<{ status, exit, out }>  status: 3=完成 4=协议错误 5=socket 错误
 *   window.MeilinSSH.RELAY_OK / RELAY_UNSUPPORTED  传输可用性探测
 */
(function () {
  'use strict'

  var wasmCache = null
  var wasmLoading = null

  function loadSshWasm() {
    if (wasmCache) return Promise.resolve(wasmCache)
    if (wasmLoading) return wasmLoading
    wasmLoading = (async function () {
      var res = await fetch('/wasm/ssh.wasm')
      if (!res.ok) throw new Error('ssh.wasm 加载失败（HTTP ' + res.status + '，请先运行 sh scripts/build-moonbit.sh）')
      var buf = await res.arrayBuffer()
      var mod = await WebAssembly.instantiate(buf, {
        meilin_ssh: {
          meilin_ssh_random: function (ptr, len) {
            var bytes = crypto.getRandomValues(new Uint8Array(len))
            new Uint8Array(api.memory.buffer).set(bytes, ptr)
            return len
          }
        }
      })
      var api = (mod.instance ? mod.instance.exports : mod.exports)
      wasmCache = api
      return api
    })()
    return wasmLoading
  }

  // 探测传输层是否可用：给中继端点发个普通 GET，WS 升级前先看它是否存在
  // node 本地服务器返回 426（需要升级）；CF Worker 返回 501 明确不支持
  var RELAY_OK = 'ok'
  var RELAY_UNSUPPORTED = 'unsupported'

  async function probeRelay() {
    try {
      var res = await fetch('/api/ssh-tcp?probe=1', { method: 'GET' })
      if (res.status === 501) return RELAY_UNSUPPORTED
      if (res.status === 426 || res.status === 400 || res.ok) return RELAY_OK
      return RELAY_UNSUPPORTED
    } catch (e) {
      return RELAY_UNSUPPORTED
    }
  }

  /**
   * 执行一次 SSH exec 会话
   * @param {object} opts
   *   host/port/user/password/command
   *   onOut(string)  —— 通道数据实时回调
   *   onInfo(string) —— 协议阶段信息（握手/认证/通道），可选
   * @returns Promise<{status, exit, out}>
   */
  async function sshExec(opts) {
    var api = await loadSshWasm()
    var host = opts.host || '127.0.0.1'
    var port = opts.port || 22
    var user = opts.user || ''
    var password = opts.password || ''
    var command = opts.command || ''
    if (!user) throw new Error('缺少用户名：ssh user@host ...')
    if (!command) throw new Error('当前仅支持 exec 模式：ssh [user@]host [-p port] <command...>')

    var h = api.ssh_new()
    var enc = new TextEncoder()
    function setStr(fn, s) {
      var b = enc.encode(s)
      var p = api.alloc(b.length || 1)
      new Uint8Array(api.memory.buffer).set(b, p)
      fn(h, p, b.length)
    }
    setStr(api.ssh_set_user, user)
    setStr(api.ssh_set_password, password)
    setStr(api.ssh_set_command, command)
    api.ssh_connect(h)

    // WebSocket 中继：二进制帧 = 透传 TCP 字节
    var loc = null
    try { loc = window.location } catch (e) {}
    if (!loc) loc = { protocol: 'http:', host: '127.0.0.1' }
    var proto = loc.protocol === 'https:' ? 'wss:' : 'ws:'
    var url = proto + '//' + loc.host + '/api/ssh-tcp?host=' +
      encodeURIComponent(host) + '&port=' + encodeURIComponent(port)

    var chunks = []
    var exitCode = -1
    var status = 0
    var closed = false

    return new Promise(function (resolve) {
      var ws = null
      function finish() {
        if (!closed) {
          closed = true
          try { if (ws) ws.close() } catch (e) {}
          try { api.ssh_free(h) } catch (e) {}
          resolve({ status: status, exit: exitCode, out: chunks.join('') })
        }
      }

      function drainOut() {
        // 连接未就绪时绝不取缓冲：取出来却发不出去等于丢数据
        if (!ws || ws.readyState !== 1) return
        var cap = 65536
        var p = api.alloc(cap)
        var n = api.ssh_out(h, p, cap)
        if (n > 0) {
          var data = new Uint8Array(api.memory.buffer, p, n)
          // 发到中继前 copy 出来（内存可能增长导致 view 失效）
          var copy = new Uint8Array(data.length)
          copy.set(data)
          ws.send(copy)
        }
      }

      function pump() {
        drainOut()
        var cap = 65536
        var dp = api.alloc(cap)
        var dn = api.ssh_data(h, dp, cap)
        if (dn > 0) {
          var text = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(api.memory.buffer, dp, dn))
          chunks.push(text)
          if (opts.onOut) opts.onOut(text)
        }
        var st = api.ssh_status(h)
        if (st === 3 || st === 4 || st === 5) {
          status = st
          exitCode = api.ssh_exit(h)
          var mp = api.alloc(512)
          var mn = api.ssh_message(h, mp, 512)
          var msg = mn > 0 ? new TextDecoder('utf-8').decode(new Uint8Array(api.memory.buffer, mp, mn)) : ''
          if (msg && opts.onInfo) opts.onInfo(msg)
          finish()
        }
      }

      try {
        ws = new WebSocket(url)
      } catch (e) {
        status = 5
        if (opts.onInfo) opts.onInfo('WebSocket 创建失败：' + (e && e.message))
        finish()
        return
      }
      // 连接看门狗：服务器不可达/拒绝升级时浏览器不一定回 onerror
      var _setTimeout = (typeof setTimeout === 'function') ? setTimeout : null
      var _clearTimeout = (typeof clearTimeout === 'function') ? clearTimeout : function () {}
      var watchdog = _setTimeout
        ? _setTimeout(function () {
            if (!closed && ws.readyState !== 1) {
              if (opts.onInfo) opts.onInfo('连接中继超时：' + url)
              status = 5
              finish()
            }
          }, 15000)
        : null
      var origFinish = finish
      finish = function () {
        if (watchdog) _clearTimeout(watchdog)
        origFinish()
      }
      ws.binaryType = 'arraybuffer'
      ws.onopen = function () {
        drainOut() // 先把 banner/kexinit 发出去
      }
      ws.onmessage = function (ev) {
        var d = new Uint8Array(ev.data)
        var p = api.alloc(d.length || 1)
        new Uint8Array(api.memory.buffer).set(d, p)
        api.ssh_feed(h, p, d.length)
        pump()
      }
      ws.onerror = function () {
        if (!closed) {
          status = 5
          if (opts.onInfo) opts.onInfo('连接中继失败：' + url)
          finish()
        }
      }
      ws.onclose = function () {
        if (!closed) {
          // 服务器主动断开：若会话未完成，按错误收尾
          var st = api.ssh_status(h)
          if (st !== 3 && st !== 4 && st !== 5) {
            status = 5
            var mp = api.alloc(512)
            var mn = api.ssh_message(h, mp, 512)
            var msg = mn > 0 ? new TextDecoder('utf-8').decode(new Uint8Array(api.memory.buffer, mp, mn)) : '连接已断开'
            if (opts.onInfo) opts.onInfo(msg)
            finish()
          }
        }
      }
      pump()
    })
  }

  window.MeilinSSH = {
    exec: sshExec,
    probeRelay: probeRelay,
    RELAY_OK: RELAY_OK,
    RELAY_UNSUPPORTED: RELAY_UNSUPPORTED
  }
})()
