/* 本地 Git smart HTTP 测试服务器：把 git http-backend 包成 HTTP，用于离线验证工作台 clone/fetch
 * 用法：node test/git-http-server.cjs <项目根目录> [端口]，或 require 后调用 startGitServer(root, port)
 */
const http = require('node:http')
const { spawn } = require('node:child_process')

function startGitServer(rootDir, port = 0) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const u = new URL(req.url, 'http://localhost')
        const env = Object.assign({}, process.env, {
          GIT_PROJECT_ROOT: rootDir,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: u.pathname,
          QUERY_STRING: u.search.replace(/^\?/, ''),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers['content-type'] || '',
          REMOTE_USER: 'test',
          REMOTE_ADDR: '127.0.0.1',
          HTTP_CONTENT_ENCODING: req.headers['content-encoding'] || ''
        })
        const child = spawn('git', ['http-backend'], { env })
        const out = []
        const err = []
        child.stdout.on('data', (d) => out.push(d))
        child.stderr.on('data', (d) => err.push(d))
        child.on('error', (e) => { res.writeHead(500); res.end(String(e)) })
        child.on('close', (code) => {
          if (code !== 0) {
            res.writeHead(500, { 'Content-Type': 'text/plain' })
            res.end('git http-backend failed: ' + Buffer.concat(err).toString('utf8'))
            return
          }
          const buf = Buffer.concat(out)
          const crlf = buf.indexOf('\r\n\r\n')
          const lf = buf.indexOf('\n\n')
          const sep = crlf >= 0 ? crlf : lf
          const sepLen = crlf >= 0 ? 4 : 2
          if (sep < 0) { res.writeHead(500); res.end('bad CGI response'); return }
          const head = buf.slice(0, sep).toString('utf8').split(/\r?\n/)
          const body = buf.slice(sep + sepLen)
          let status = 200
          const headers = {}
          head.forEach((line) => {
            const i = line.indexOf(':')
            if (i < 0) return
            const k = line.slice(0, i).trim()
            const v = line.slice(i + 1).trim()
            if (k.toLowerCase() === 'status') status = parseInt(v, 10) || 200
            else headers[k] = v
          })
          res.writeHead(status, headers)
          res.end(body)
        })
        child.stdin.end(Buffer.concat(chunks))
      })
    })
    server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port }))
    server.on('error', reject)
  })
}

module.exports = { startGitServer }
if (require.main === module) {
  const root = process.argv[2]
  const port = parseInt(process.argv[3] || '3460', 10)
  if (!root) { console.error('用法：node test/git-http-server.cjs <项目根目录> [端口]'); process.exit(1) }
  startGitServer(root, port).then(({ port }) => console.log('git server: http://127.0.0.1:' + port))
}
