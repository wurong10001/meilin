/**
 * codespace-relay.js —— 本地开发服务器：GitHub Codespace SSH 中继
 *
 * 流程（与 gh CLI 的 codespace ssh 一致，全部在 node 侧完成）：
 *   1. 用浏览器传来的 GitHub Token 调 Codespaces API（internal=true&refresh=true）
 *      拿到 connection.tunnelProperties（ServiceUri/TunnelId/ClusterId/Domain/
 *      ConnectAccessToken/ManagePortsAccessToken）；codespace 未运行时先启动再等就绪
 *   2. 用 @microsoft/dev-tunnels SDK 连接隧道（SSH over 中继）
 *   3. 转发 codespace 内部端口 16634，经最小 gRPC 客户端调用
 *      SshServerHost/StartRemoteServerAsync → 拿到 SSH 端口与用户名
 *   4. 再开一个到 SSH 端口的流，与浏览器 WebSocket 透传
 *
 * WebSocket 协议（浏览器侧 ssh.js）：
 *   服务端先发一帧 JSON：{"type":"ready","user":"...","port":1234}
 *   或 {"type":"error","message":"..."}，随后双方均为裸 SSH 字节
 *
 * 仅本地 node 服务器使用；Cloudflare Workers 无原始 TCP/隧道能力。
 */
'use strict'

const http2 = require('node:http2')

const CODESPACES_INTERNAL_PORT = 16634
const GRPC_METHOD = '/Codespaces.Grpc.SshServerHostService.v1.SshServerHost/StartRemoteServerAsync'
const CONNECT_TIMEOUT_MS = 240000

// ---------------- WebSocket 帮助（RFC 6455，二进制帧） ----------------

function wsSend(socket, data, opcode) {
  const payload = Buffer.from(data)
  const op = opcode == null ? 0x02 : opcode
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[1] = len
  } else if (len < 0x10000) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeUInt32BE(Math.floor(len / 0x100000000), 2)
    header.writeUInt32BE(len % 0x100000000, 6)
  }
  header[0] = 0x80 | op
  socket.write(Buffer.concat([header, payload]))
}

// 帧解析：客户端帧带掩码；返回 { opcode, payload }
function makeWsReader(socket, onMessage, onClose, initialBuf) {
  let buf = initialBuf ? Buffer.from(initialBuf) : Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      if (buf.length < 2) return
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let len = buf[1] & 0x7f
      let off = 2
      if (len === 126) {
        if (buf.length < 4) return
        len = buf.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (buf.length < 10) return
        len = buf.readUInt32BE(2) * 0x100000000 + buf.readUInt32BE(6)
        off = 10
      }
      const maskLen = masked ? 4 : 0
      if (buf.length < off + maskLen + len) return
      let payload = buf.subarray(off + maskLen, off + maskLen + len)
      if (masked) {
        const mask = buf.subarray(off, off + 4)
        payload = Buffer.from(payload)
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
      }
      buf = buf.subarray(off + maskLen + len)
      if (opcode === 0x08) {
        onClose && onClose()
        return
      }
      if (opcode === 0x09) {
        wsSend(socket, payload, 0x0a) // ping → pong
        continue
      }
      if (opcode === 0x01 || opcode === 0x02 || opcode === 0x00) {
        onMessage && onMessage(payload, opcode)
        continue
      }
    }
  })
}

// ---------------- 极简 gRPC 客户端（HTTP/2 over 任意 Duplex） ----------------

// protobuf 读取：varint / 字符串
function readVarint(buf, off) {
  let result = 0
  let shift = 0
  while (off < buf.length) {
    const b = buf[off++]
    result |= (b & 0x7f) * Math.pow(2, shift)
    shift += 7
    if ((b & 0x80) === 0) return [result, off]
  }
  return [NaN, off]
}

function parseStartRemoteServerResponse(proto) {
  const out = { result: false, serverPort: '', user: '', message: '' }
  let off = 0
  while (off < proto.length) {
    const [tag, o1] = readVarint(proto, off)
    if (!isFinite(tag)) break
    off = o1
    const field = tag >> 3
    const wireType = tag & 0x07
    if (wireType === 0) {
      const [v, o2] = readVarint(proto, off)
      off = o2
      if (field === 1) out.result = v !== 0
    } else if (wireType === 2) {
      const [len, o2] = readVarint(proto, off)
      off = o2
      const str = proto.subarray(off, off + len).toString('utf8')
      off += len
      if (field === 2) out.serverPort = str
      else if (field === 3) out.user = str
      else if (field === 4) out.message = str
    } else {
      break // 未知的 wire type
    }
  }
  return out
}

/**
 * 编码 StartRemoteServerRequest{UserPublicKey} 的 gRPC 帧
 * 空 key 时为空 protobuf（5 字节零帧头）
 */
function encodeStartRemoteServerRequest(userPublicKey) {
  if (!userPublicKey) return Buffer.from([0, 0, 0, 0, 0])
  const k = Buffer.from(userPublicKey, 'utf8')
  const lenBytes = []
  let n = k.length
  while (n >= 0x80) {
    lenBytes.push((n & 0x7f) | 0x80)
    n = Math.floor(n / 128)
  }
  lenBytes.push(n)
  const msg = Buffer.concat([Buffer.from([0x0a]), Buffer.from(lenBytes), k])
  const hdr = Buffer.alloc(5)
  hdr.writeUInt32BE(msg.length, 1)
  return Buffer.concat([hdr, msg])
}

/**
 * WS 握手后等浏览器的公钥控制帧 {"type":"pubkey","key":"ssh-ed25519 ..."}
 * 浏览器总是立即发一帧（带或不带 key）；超时或收到非公钥帧则不带公钥继续。
 * 未消费的剩余数据通过 onLeftover 交给后续的主读取循环。
 */
/**
 * WS 握手后等浏览器的初始控制帧（浏览器 WebSocket 不能设自定义头，token 也走帧）：
 *   {"type":"hello","token":"...","pubkey":"ssh-ed25519 ..."}
 * token/pubkey 均可选；超时或收到非控制帧则按已有信息继续。
 * 未消费的剩余数据通过 onLeftover 交给后续的主读取循环。
 */
function waitForHelloFrame(socket, onLeftover) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0)
    let done = false
    const finish = (v, leftover) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.removeAllListeners('data')
      if (leftover && leftover.length && onLeftover) onLeftover(leftover)
      resolve(v)
    }
    const timer = setTimeout(() => finish(null), 8000)
    socket.on('data', (chunk) => {
      if (done) return
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        if (buf.length < 2) return
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          off = 4
        } else if (len === 127) {
          if (buf.length < 10) return
          len = buf.readUInt32BE(2) * 0x100000000 + buf.readUInt32BE(6)
          off = 10
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < off + maskLen + len) return
        let payload = buf.subarray(off + maskLen, off + maskLen + len)
        if (masked) {
          const mask = buf.subarray(off, off + 4)
          payload = Buffer.from(payload)
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
        }
        const rest = buf.subarray(off + maskLen + len)
        buf = Buffer.alloc(0)
        if (opcode === 0x08) {
          finish({ token: null, pubkey: null }, rest)
          return
        }
        if (opcode === 0x01) {
          try {
            const j = JSON.parse(payload.toString('utf8'))
            if (j && j.type === 'hello') {
              finish(
                {
                  token: typeof j.token === 'string' && j.token.length > 0 ? j.token : null,
                  pubkey: typeof j.pubkey === 'string' && j.pubkey.length > 0 ? j.pubkey.trim() : null,
                },
                rest,
              )
              return
            }
            if (j && j.type === 'pubkey' && typeof j.key === 'string') {
              finish({ token: null, pubkey: j.key.trim() || null }, rest)
              return
            }
          } catch (e) {}
          // 无法识别的控制帧：忽略剩余解析，直接继续（避免误吞 SSH 字节）
          finish({ token: null, pubkey: null }, Buffer.concat([payload, rest]))
          return
        }
        // 二进制帧（SSH 字节先到了）：原样交还
        finish({ token: null, pubkey: null }, Buffer.concat([payload, rest]))
        return
      }
    })
  })
}

/**
 * 在隧道流上调用 StartRemoteServerAsync
 * @param {import('stream').Duplex} stream 到 codespace-agent 端口 16634 的流
 */
function startSshServerRpc(stream, rpcAuthToken, userPublicKey) {
  return new Promise((resolve, reject) => {
    const session = http2.connect('http://codespace-agent', {
      createConnection: () => stream,
    })
    const timer = setTimeout(() => {
      try { session.destroy() } catch (e) {}
      reject(new Error('StartSSHServer RPC 超时'))
    }, 30000)
    session.on('error', (e) => {
      clearTimeout(timer)
      reject(new Error('gRPC 会话错误：' + (e && e.message)))
    })
    const headers = {
      ':method': 'POST',
      ':path': GRPC_METHOD,
      'content-type': 'application/grpc',
      te: 'trailers',
    }
    if (rpcAuthToken) {
      // codespace agent 的 gRPC 需要 Bearer 令牌（隧道 connectAccessToken）
      headers['authorization'] = 'Bearer ' + rpcAuthToken
    }
    const req = session.request(headers)
    // 非 gRPC 响应（如 401）没有 trailers 事件，要监听 response 给出明确错误
    req.on('response', (rspHeaders) => {
      const status = String(rspHeaders[':status'] || '')
      if (status && status !== '200') {
        clearTimeout(timer)
        try { session.destroy() } catch (e) {}
        reject(new Error('gRPC HTTP ' + status + '（可能令牌/隧道已过期）'))
      }
    })
    // StartRemoteServerRequest{UserPublicKey} 编码为 gRPC 帧
    const frame = encodeStartRemoteServerRequest(userPublicKey)
    req.end(frame)
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('trailers', (trailers) => {
      clearTimeout(timer)
      // node http2 的 trailers 是对象（可能有 .get，也可能直接是键值）
      const get = (k) => (typeof trailers.get === 'function' ? trailers.get(k) : trailers[k])
      const status = get('grpc-status')
      if (status && status !== '0') {
        try { session.destroy() } catch (e) {}
        reject(new Error('gRPC 失败（status ' + status + '）：' + (get('grpc-message') || '')))
        return
      }
      const body = Buffer.concat(chunks)
      try { session.destroy() } catch (e) {}
      // 跳过 5 字节 gRPC 帧头（压缩标志 + 长度）
      const proto = body.length > 5 ? body.subarray(5) : body
      resolve(parseStartRemoteServerResponse(proto))
    })
    req.on('error', (e) => {
      clearTimeout(timer)
      reject(new Error('gRPC 请求错误：' + (e && e.message)))
    })
  })
}

// ---------------- Codespaces API ----------------

function codespaceFetch(name, token, internal) {
  const url =
    'https://api.github.com/user/codespaces/' + encodeURIComponent(name) +
    (internal ? '?internal=true&refresh=true' : '')
  return new Promise((resolve, reject) => {
    const lib = require('node:https')
    lib.get(url, {
      headers: {
        Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'meilin',
      },
    }, (res) => {
      const data = []
      res.on('data', (c) => data.push(c))
      res.on('end', () => {
        const body = Buffer.concat(data).toString('utf8')
        if (res.statusCode !== 200) {
          reject(new Error('Codespaces API 返回 ' + res.statusCode + '：' + (body || '').slice(0, 120)))
          return
        }
        try { resolve(JSON.parse(body)) } catch (e) { reject(new Error('解析 Codespaces 响应失败')) }
      })
    }).on('error', (e) => reject(new Error('请求 Codespaces API 失败：' + e.message)))
  })
}

function codespaceStart(name, token) {
  return new Promise((resolve, reject) => {
    const lib = require('node:https')
    const req = lib.request(
      'https://api.github.com/user/codespaces/' + encodeURIComponent(name) + '/start',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'meilin',
          'Content-Length': 0,
        },
      },
      (res) => {
        res.resume()
        if (res.statusCode === 202 || res.statusCode === 200) resolve()
        else reject(new Error('启动 Codespace 失败（HTTP ' + res.statusCode + '）'))
      }
    )
    req.on('error', (e) => reject(new Error('启动请求失败：' + e.message)))
    req.end()
  })
}

// ---------------- 主入口：处理 /api/codespace-ssh 升级 ----------------

/**
 * @param {import('http').IncomingMessage} req 升级请求
 * @param {import('net').Socket} socket
 * @param {object} deps 注入（便于测试）
 */
async function codespaceSshRelay(req, socket) {
  const url = new URL(req.url, 'http://localhost')
  const code = url.searchParams.get('code')
  const headerToken = req.headers['x-github-token']

  if (!code) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  let token = headerToken

  const log = (msg) => { try { console.log('[codespace-ssh] ' + code + ': ' + msg) } catch (e) {} }
  const failHttp = (status, msg) => {
    socket.write('HTTP/1.1 ' + status + ' Connection close\r\nConnection: close\r\n\r\n' + msg)
    socket.destroy()
  }
  const failWs = (msg) => {
    wsSend(socket, Buffer.from(JSON.stringify({ type: 'error', message: msg })), 0x01)
    setTimeout(() => { try { socket.destroy() } catch (e) {} }, 300)
  }

  // WS 握手（先建立，报告进度用控制帧）
  const cryptoLib = require('node:crypto')
  const key = req.headers['sec-websocket-key']
  if (!key) { failHttp(400, 'missing key'); return }
  const accept = cryptoLib.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')

  const watchdog = setTimeout(() => {
    failWs('连接 Codespace 超时')
  }, CONNECT_TIMEOUT_MS)

 try {
   // 1. 拿 codespace（带 tunnelProperties）；未运行则先启动
    // 0. 先收浏览器的初始控制帧（token + 登录公钥）
    let leftoverBuf
    const hello = await waitForHelloFrame(socket, (b) => { leftoverBuf = b })
    if (hello && hello.token) token = hello.token
    const userPublicKey = hello && hello.pubkey
    log((hello && hello.token ? '收到 token，' : '') + (userPublicKey ? '收到登录公钥（' + userPublicKey.length + ' 字符）' : '未收到公钥，按无密钥连接'))
    if (!token) {
      throw new Error('缺少 GitHub Token：请先在工作台登录 GitHub，或在控制帧中提供 token')
    }

   let cs = await codespaceFetch(code, token, true)
    if (cs.state !== 'Available') {
      log('state=' + cs.state + '，尝试启动')
      await codespaceStart(code, token).catch((e) => { throw e })
      // 轮询到 Available（connection 需要刷新）
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 2000))
        cs = await codespaceFetch(code, token, true)
        if (cs.state === 'Available') break
        if (cs.state === 'Failed' || cs.state === 'Error') throw new Error('Codespace 启动失败（' + cs.state + '）')
      }
      if (cs.state !== 'Available') throw new Error('等待 Codespace 就绪超时（当前状态：' + cs.state + '）')
    }

    const tp = cs.connection && cs.connection.tunnelProperties
    if (!tp || !tp.connectAccessToken || !tp.tunnelId) {
      throw new Error('缺少隧道信息（tunnelProperties），请确认 Codespace 处于运行状态')
    }

    // 2. 连接 dev-tunnels
    const { TunnelManagementHttpClient, ManagementApiVersions } = require('@microsoft/dev-tunnels-management')
    // 注意：MultiModeTunnelClient 在 node 版 SDK 里是 stub（connect() 永不 resolve），
    // 真正的实现是 TunnelRelayTunnelClient（需要传入 managementClient）
    const { TunnelRelayTunnelClient } = require('@microsoft/dev-tunnels-connections')
    const { TunnelAccessScopes } = require('@microsoft/dev-tunnels-contracts')

    const mgmt = new TunnelManagementHttpClient(
      [{ name: 'meilin' }],
      ManagementApiVersions.Version20230927preview,
      undefined,
      tp.serviceUri
    )
    log('tunnel: ' + tp.tunnelId + ' cluster=' + tp.clusterId)
    let tunnel = await mgmt.getTunnel(
      { tunnelId: tp.tunnelId, clusterId: tp.clusterId, domain: tp.domain },
      { includePorts: true, accessToken: tp.connectAccessToken }
    )
    log('getTunnel 返回: ' + (tunnel ? 'ok' : 'null'))
    if (!tunnel) throw new Error('隧道查询返回空')
    tunnel.accessTokens = {}
    tunnel.accessTokens[TunnelAccessScopes.Connect] = tp.connectAccessToken
    if (tp.managePortsAccessToken) {
      tunnel.accessTokens[TunnelAccessScopes.ManagePorts] = tp.managePortsAccessToken
    }

    const tunnelClient = new TunnelRelayTunnelClient(mgmt)
    tunnelClient.acceptLocalConnectionsForForwardedPorts = false
    log('开始 tunnelClient.connect')
    await tunnelClient.connect(tunnel)
    log('tunnel connected')

    // 3. StartSSHServer RPC
    await tunnelClient.waitForForwardedPort(CODESPACES_INTERNAL_PORT)
    const rpcStream = await tunnelClient.connectToForwardedPort(CODESPACES_INTERNAL_PORT)
    const r = await startSshServerRpc(rpcStream, tp.connectAccessToken, userPublicKey)
    if (!r.result || !r.serverPort) {
      throw new Error('启动远程 SSH 服务器失败：' + (r.message || '未知错误'))
    }
    log('ssh server port=' + r.serverPort + ' user=' + r.user)

    // 4. 连接 SSH 端口
    // gh CLI 同款流程：SSH 服务器端口由 RPC 启动，须先在隧道上注册端口并刷新，
    // 端口才会出现在转发列表里（createTunnelPort 已存在时返回已存在的端口）
    const sshPort = parseInt(r.serverPort, 10)
    try {
      await mgmt.createTunnelPort(
        tunnel,
        { portNumber: sshPort, protocol: 'https' },
        { includePorts: true },
      )
      log('tunnel port 已注册：' + sshPort)
    } catch (e) {
      // 409 = 端口已存在，可忽略
      log('tunnel port 注册：' + (e && e.message))
    }
    await tunnelClient.refreshPorts()
    await tunnelClient.waitForForwardedPort(sshPort)

    const sshStream = await tunnelClient.connectToForwardedPort(parseInt(r.serverPort, 10))

    // 5. 通知浏览器就绪（用户名来自 RPC），然后透传
    wsSend(socket, Buffer.from(JSON.stringify({ type: 'ready', user: r.user, port: parseInt(r.serverPort, 10) })), 0x01)

    clearTimeout(watchdog)
    makeWsReader(
      socket,
      (payload) => { try { sshStream.write(payload) } catch (e) {} },
      () => { try { sshStream.end() } catch (e) {} },
      leftoverBuf,
    )
    sshStream.on('data', (chunk) => wsSend(socket, chunk))
    sshStream.on('end', () => { try { socket.end() } catch (e) {} })
    sshStream.on('error', (e) => { try { socket.end() } catch (er) {} })
    socket.on('close', () => {
      try { sshStream.destroy() } catch (e) {}
      try { tunnelClient.dispose && tunnelClient.dispose() } catch (e) {}
    })
    socket.on('error', () => {
      try { sshStream.destroy() } catch (e) {}
      try { socket.destroy() } catch (e) {}
    })
  } catch (e) {
    clearTimeout(watchdog)
    log('失败：' + (e && e.message))
    failWs(e && e.message ? e.message : String(e))
  }
}

module.exports = { codespaceSshRelay }
