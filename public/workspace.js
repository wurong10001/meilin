/* meilin 工作台：浏览器内虚拟文件系统 + Git 增量缓存 + 工具命令
 *
 * 依赖（index.html 中按顺序先加载）：
 *   /vendor/workbench.js —— 打包好的 isomorphic-git / LightningFS（IndexedDB 持久化 fs）
 *   /wasm/sha1.wasm      —— MoonBit 编译的 wasm32 SHA-1 模块（按需加载）
 *
 * 对外暴露 window.Workspace：
 *   open()       初始化并显示欢迎信息（幂等）
 *   exec(line)   执行一条命令（异步，返回本次输出字符串）
 *   historyKey(k) 输入框历史↑↓，返回是否已处理
 *
 * 文件系统默认根目录 /workspace，数据存于浏览器 IndexedDB（fs 名 meilin-workspace），
 * 刷新页面后保留；清站点数据会丢失（与所有浏览器本地存储一致）。
 */
(function () {
  'use strict'

  var ROOT = '/workspace'
  var GIT_PROXY = '/api/git-proxy'

  var fs = null
  var pfs = null
  var cwd = ROOT
  var initPromise = null
  var outputEl = null
  var pathEl = null
  var welcomeShown = false
  var history = []
  var histIdx = 0
  var wasmExports = null
  var domBound = false

  function byId(id) { return document.getElementById(id) }

  function syncPath() {
    if (pathEl) pathEl.textContent = cwd
  }

  function line(text, cls) {
    if (!outputEl) return
    var div = document.createElement('div')
    div.className = 'wb-line' + (cls ? ' ' + cls : '')
    div.textContent = text == null ? '' : String(text)
    outputEl.appendChild(div)
    // 输出行数上限，避免长时间使用后 DOM 无限增长
    while (outputEl.children.length > 600) outputEl.removeChild(outputEl.firstChild)
    outputEl.scrollTop = outputEl.scrollHeight
  }

  function printLines(text) {
    String(text == null ? '' : text).split('\n').forEach(function (l) { line(l) })
  }

  function showCommand(text) {
    if (!outputEl) return
    var div = document.createElement('div')
    div.className = 'wb-line wb-cmd'
    var prompt = document.createElement('span')
    prompt.className = 'wb-prompt'
    prompt.textContent = cwd + ' >'
    div.appendChild(prompt)
    var span = document.createElement('span')
    span.className = 'wb-cmd-text'
    span.textContent = ' ' + text
    div.appendChild(span)
    outputEl.appendChild(div)
    outputEl.scrollTop = outputEl.scrollHeight
  }

  function welcome() {
    line('meilin 工作模式 · 虚拟文件系统 /workspace（IndexedDB 本地持久化）', 'wb-title')
    line('输入 help 查看命令；当前为工作模式，聊天记录不受影响。', 'wb-dim')
  }

  function ensureInit() {
    if (initPromise) return initPromise
    initPromise = (async function () {
      if (!window.LightningFS) throw new Error('工作模式依赖未加载（缺少 /vendor/workbench.js）')
      fs = new window.LightningFS('meilin-workspace')
      pfs = fs.promises
      try { await pfs.mkdir(ROOT) } catch (e) {}
      try {
        var st = await pfs.stat(ROOT)
        cwd = st.isDirectory() ? ROOT : '/'
      } catch (e) { cwd = '/' }
      outputEl = byId('wb-output')
      pathEl = byId('wb-path')
      bindDom()
      syncPath()
      return api
    })()
    return initPromise
  }

  function bindDom() {
    if (domBound) return
    domBound = true
    var clearBtn = byId('wb-clear')
    if (clearBtn) clearBtn.onclick = function () {
      if (outputEl) outputEl.innerHTML = ''
      line('已清屏。输入 help 查看命令。', 'wb-dim')
    }
  }

  /* ---------------- 路径工具 ---------------- */

  function normalizePath(p) {
    if (p == null || p === '') return cwd
    p = String(p)
    if (p === '~') p = ROOT
    else if (p.indexOf('~/') === 0) p = ROOT + p.slice(1)
    var base = p.charAt(0) === '/' ? '' : cwd
    var parts = (base + '/' + p).split('/')
    var stack = []
    parts.forEach(function (seg) {
      if (!seg || seg === '.') return
      if (seg === '..') { if (stack.length) stack.pop(); return }
      stack.push(seg)
    })
    return '/' + stack.join('/')
  }

  function joinPath(dir, name) {
    return (dir === '/' ? '' : dir) + '/' + name
  }

  async function statSafe(p) {
    try { return await pfs.stat(p) } catch (e) { return null }
  }

  async function exists(p) {
    return (await statSafe(normalizePath(p))) != null
  }

  async function isDir(p) {
    var st = await statSafe(normalizePath(p))
    return !!(st && st.isDirectory())
  }

  async function ensureDir(p) {
    p = normalizePath(p)
    if (p === '/') return
    var parts = p.split('/').filter(Boolean)
    var cur = ''
    for (var i = 0; i < parts.length; i++) {
      cur += '/' + parts[i]
      try { await pfs.mkdir(cur) } catch (e) {}
    }
  }

  async function readText(p) {
    var data = await pfs.readFile(p, 'utf8')
    if (typeof data === 'string') return data
    if (data && data.buffer) {
      try { return new TextDecoder().decode(data) } catch (e) {}
    }
    return String(data == null ? '' : data)
  }

  async function readBytes(p) {
    var data = await pfs.readFile(p)
    if (typeof data === 'string') return new TextEncoder().encode(data)
    if (data && data.buffer) {
      // 可能带 offset/length 的 Buffer 视图，或 ArrayBuffer
      if (data.byteLength != null && data.byteOffset != null) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      return new Uint8Array(data)
    }
    return new TextEncoder().encode(String(data == null ? '' : data))
  }

  async function writeText(p, text) {
    var parent = p.slice(0, p.lastIndexOf('/')) || '/'
    await ensureDir(parent)
    await pfs.writeFile(p, String(text), 'utf8')
  }

  function tokenize(input) {
    var out = []
    var cur = ''
    var quote = null
    var has = false
    var s = String(input == null ? '' : input)
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i)
      if (quote) {
        if (ch === '\\' && quote === '"' && i + 1 < s.length) { cur += s.charAt(++i); continue }
        if (ch === quote) { quote = null; continue }
        cur += ch
      } else if (ch === '"' || ch === "'") {
        quote = ch
        has = true
      } else if (/\s/.test(ch)) {
        if (cur !== '' || has) { out.push(cur); cur = ''; has = false }
      } else {
        cur += ch
      }
    }
    if (cur !== '' || has) out.push(cur)
    return out
  }

  /* ---------------- 命令实现 ---------------- */

  var HELP = [
    '可用命令：',
    '  help                    显示本帮助',
    '  pwd                     当前目录',
    '  ls [路径]               列出目录内容',
    '  cd [路径]               切换目录（默认 /workspace）',
    '  cat <文件>              查看文本文件',
    '  write <文件> <文本>     写入文本（覆盖，自动建父目录）',
    '  echo <文本> > <文件>    写入文本（末尾带换行）',
    '  mkdir <目录>            新建目录（多级）',
    '  touch <文件>            新建空文件',
    '  rm [-r] <路径>          删除文件/目录（目录需 -r）',
    '  sha1 <文本>             计算文本 SHA-1（MoonBit wasm32 模块）',
    '  git hash-object <文件>  计算 Git blob 的 SHA-1（MoonBit wasm32）',
    '  git clone <url> [目录]  克隆仓库（默认浅克隆，本地缓存）',
    '  git fetch [目录]        增量拉取远程更新（对象缓存）',
    '  git pull [目录]         拉取并快进当前分支',
    '  git status [目录]       查看工作区状态',
    '  git log [目录] [条数]   最近提交记录',
    '  git remote [目录]       查看远程地址',
    '  gh codespace list [-R owner/repo]        列出 Codespaces',
    '  gh codespace create -r owner/repo [-b 分支]  为仓库创建 Codespace',
    '  gh codespace start -c 名称               启动 Codespace',
    '  gh codespace stop -c 名称                停止 Codespace',
    '  gh codespace delete -c 名称              删除 Codespace（需确认）',
    '  gh codespace ssh -c 名称                 复制本机 SSH 命令',
    '  clear                   清屏'
  ].join('\n')

  async function sha1Hex(bytes) {
    var ex = await loadWasm()
    // MoonBit wasm1 ABI：Bytes 指针指向数据区，长度在 ptr-4；导出函数用指针传参/返回
    var inPtr = ex.alloc(bytes.length || 1)
    if (bytes.length) new Uint8Array(ex.memory.buffer).set(bytes, inPtr)
    var outPtr = ex.sha1(inPtr, bytes.length)
    var digest = new Uint8Array(ex.memory.buffer, outPtr, 20)
    var hex = ''
    for (var i = 0; i < 20; i++) hex += (digest[i] < 16 ? '0' : '') + digest[i].toString(16)
    return hex
  }

  async function loadWasm() {
    if (wasmExports) return wasmExports
    var res = await fetch('/wasm/sha1.wasm')
    if (!res.ok) throw new Error('sha1.wasm 加载失败（HTTP ' + res.status + '）')
    var buf = await res.arrayBuffer()
    var mod = await WebAssembly.instantiate(buf, {})
    wasmExports = (mod.instance ? mod.instance.exports : mod.exports)
    return wasmExports
  }

  async function cmdLs(args) {
    var p = normalizePath(args[0] || '.')
    var st = await pfs.stat(p)
    if (!st.isDirectory()) return p
    var names = await pfs.readdir(p)
    names.sort()
    if (!names.length) return '（空目录）'
    var out = []
    for (var i = 0; i < names.length; i++) {
      var s = await statSafe(joinPath(p, names[i]))
      out.push(names[i] + (s && s.isDirectory() ? '/' : ''))
    }
    return out.join('\n')
  }

  async function cmdRm(args) {
    var recursive = false
    var target = null
    args.forEach(function (a) {
      if (a === '-r' || a === '-rf' || a === '-R') recursive = true
      else if (target == null) target = a
    })
    if (!target) throw new Error('用法：rm [-r] <路径>')
    var p = normalizePath(target)
    if (p === '/' || p === ROOT) throw new Error('拒绝删除根目录：' + p)
    var st = await pfs.stat(p)
    if (st.isDirectory()) {
      var names = await pfs.readdir(p)
      if (names.length && !recursive) throw new Error('目录非空：' + p + '（用 rm -r 删除）')
      await rmTree(p)
      return '已删除目录：' + p
    }
    await pfs.unlink(p)
    return '已删除文件：' + p
  }

  async function rmTree(p) {
    var st = await pfs.stat(p)
    if (!st.isDirectory()) { await pfs.unlink(p); return }
    var names = await pfs.readdir(p)
    for (var i = 0; i < names.length; i++) {
      await rmTree(joinPath(p, names[i]))
    }
    await pfs.rmdir(p)
  }

  /* ---------------- Git ---------------- */

  function gitLib() {
    if (!window.isomorphicGit) throw new Error('Git 模块未加载（缺少 /vendor/workbench.js）')
    return window.isomorphicGit
  }

  function gitHttp() {
    if (!window.isomorphicGitHttp) throw new Error('Git HTTP 模块未加载')
    return window.isomorphicGitHttp
  }

  async function findRepoDir(start) {
    var p = start || cwd
    for (;;) {
      var st = await statSafe(joinPath(p, '.git'))
      if (st && st.isDirectory()) return p
      if (!p || p === '/') return null
      p = p.slice(0, p.lastIndexOf('/')) || '/'
    }
  }

  async function requireRepoDir(arg) {
    var dir = arg ? normalizePath(arg) : await findRepoDir(cwd)
    if (!dir) throw new Error('当前不在 Git 仓库中：先 cd 进入仓库，或 git clone 一个')
    var st = await statSafe(joinPath(dir, '.git'))
    if (!st || !st.isDirectory()) throw new Error('不是 Git 仓库：' + dir)
    return dir
  }

  async function gitClone(args) {
    if (!args[0]) throw new Error('用法：git clone <url> [目录]')
    var url = String(args[0])
    if (!/^https?:\/\//i.test(url)) throw new Error('只支持 http(s) 仓库地址')
    var m = url.replace(/\/+$/, '').match(/\/([^\/]+?)(?:\.git)?$/)
    var name = args[1] || (m ? m[1] : 'repo')
    var dir = normalizePath(name)
    if (dir === '/' || dir === ROOT) throw new Error('无效的目标目录：' + dir)
    var st = await statSafe(dir)
    if (st) {
      if (!st.isDirectory()) throw new Error('目标路径已存在且不是目录：' + dir)
      var entries = await pfs.readdir(dir)
      if (entries.length) throw new Error('目标目录已存在且非空：' + dir)
      await pfs.rmdir(dir)
    }
    await ensureDir(dir.slice(0, dir.lastIndexOf('/')) || '/')
    line('正在克隆 ' + url + '（浅克隆，对象缓存到 IndexedDB）…', 'wb-dim')
    await gitLib().clone({
      fs: fs,
      http: gitHttp(),
      dir: dir,
      url: url,
      corsProxy: GIT_PROXY,
      singleBranch: true,
      depth: 1
    })
    return '克隆完成 → ' + dir + '\n提示：cd ' + dir + ' 进入仓库，git log 查看提交'
  }

  async function gitRemoteFor(dir) {
    var remotes = await gitLib().listRemotes({ fs: fs, dir: dir })
    if (!remotes || !remotes.length) throw new Error('仓库没有配置远程地址')
    var r = remotes.filter(function (x) { return x.remote === 'origin' })[0] || remotes[0]
    if (!r.url) throw new Error('远程缺少 URL')
    return r
  }

  async function gitFetch(args) {
    var dir = await requireRepoDir(args[0])
    var remote = await gitRemoteFor(dir)
    var branch = await gitLib().currentBranch({ fs: fs, dir: dir })
    line('正在拉取 ' + remote.url + ' …', 'wb-dim')
    var opts = { fs: fs, http: gitHttp(), dir: dir, url: remote.url, corsProxy: GIT_PROXY }
    if (branch) { opts.singleBranch = true; opts.ref = branch }
    var res = await gitLib().fetch(opts)
    var head = res && res.fetchHead ? String(res.fetchHead) : ''
    return '拉取完成（缺失对象已缓存，未变更的对象不会重复下载）' +
      (head ? '\n远端 HEAD：' + head.slice(0, 10) : '') +
      '\n提示：git pull 可更新工作区'
  }

  async function gitPull(args) {
    var dir = await requireRepoDir(args[0])
    var remote = await gitRemoteFor(dir)
    var branch = await gitLib().currentBranch({ fs: fs, dir: dir })
    if (!branch) throw new Error('当前不在任何分支上（detached HEAD），无法 pull')
    line('正在拉取并快进 ' + remote.url + ' …', 'wb-dim')
    await gitLib().fastForward({
      fs: fs,
      http: gitHttp(),
      dir: dir,
      url: remote.url,
      ref: branch,
      singleBranch: true,
      corsProxy: GIT_PROXY
    })
    return '已更新到最新：' + branch
  }

  async function gitStatus(args) {
    var dir = await requireRepoDir(args[0])
    var matrix = await gitLib().statusMatrix({ fs: fs, dir: dir })
    var lines = []
    matrix.forEach(function (row) {
      var file = row[0], head = row[1], work = row[2], stage = row[3]
      if (head === 1 && work === 1 && stage === 1) return
      var tag
      if (head === 0 && work === 2 && stage === 0) tag = '??'
      else if (head === 0 && work === 2 && stage === 2) tag = 'A '
      else if (head === 1 && work === 2 && stage === 1) tag = ' M'
      else if (head === 1 && work === 0 && stage === 1) tag = ' D'
      else if (head === 1 && work === 2 && stage === 2) tag = 'M '
      else if (head === 1 && work === 2 && stage === 0) tag = 'D '
      else tag = ' ' + head + work + stage
      lines.push(tag + ' ' + file)
    })
    if (!lines.length) return '工作区干净（没有改动）'
    return lines.join('\n')
  }

  async function gitLog(args) {
    var dir = await requireRepoDir()
    var depth = parseInt(args[0], 10)
    if (isNaN(depth) || depth < 1) depth = 10
    if (depth > 100) depth = 100
    var commits = await gitLib().log({ fs: fs, dir: dir, depth: depth })
    if (!commits || !commits.length) return '（还没有提交）'
    return commits.map(function (c) {
      var msg = c.commit && c.commit.message ? String(c.commit.message) : ''
      var first = msg.split('\n')[0]
      return c.oid.slice(0, 7) + ' ' + first
    }).join('\n')
  }

  async function gitRemote(args) {
    var dir = await requireRepoDir(args[0])
    var remotes = await gitLib().listRemotes({ fs: fs, dir: dir })
    if (!remotes || !remotes.length) return '（没有远程地址）'
    return remotes.map(function (r) { return r.remote + '\t' + r.url }).join('\n')
  }

  async function gitHashObject(args) {
    if (!args[0]) throw new Error('用法：git hash-object <文件>')
    var p = normalizePath(args[0])
    var content = await readBytes(p)
    var header = new TextEncoder().encode('blob ' + content.length + '\0')
    var all = new Uint8Array(header.length + content.length)
    all.set(header)
    all.set(content, header.length)
    return sha1Hex(all)
  }

  async function cmdGit(args) {
    var sub = args[0]
    if (sub === 'clone') return gitClone(args.slice(1))
    if (sub === 'fetch') return gitFetch(args.slice(1))
    if (sub === 'pull') return gitPull(args.slice(1))
    if (sub === 'status') return gitStatus(args.slice(1))
    if (sub === 'log') return gitLog(args.slice(1))
    if (sub === 'remote') return gitRemote(args.slice(1))
    if (sub === 'hash-object') return gitHashObject(args.slice(1))
    throw new Error('未知 git 子命令：' + (sub || '') + '\n可用：clone / fetch / pull / status / log / remote / hash-object')
  }

  function optionValue(args, names) {
    for (var i = 0; i < args.length; i++) {
      if (names.indexOf(args[i]) < 0) continue
      if (!args[i + 1] || args[i + 1].charAt(0) === '-') throw new Error('选项 ' + args[i] + ' 缺少参数')
      return args[i + 1]
    }
    return null
  }

  function positionalValue(args) {
    return args.filter(function (value, index) {
      return value.charAt(0) !== '-' && (!index || args[index - 1].charAt(0) !== '-')
    })[0] || null
  }

  async function cmdGitHub(args) {
    if (args[0] !== 'codespace') throw new Error('用法：gh codespace <list|create|start|stop|delete|ssh>')
    var sub = args[1]
    var rest = args.slice(2)
    var github = window.MeilinGitHub
    if (!github) throw new Error('GitHub 功能未加载')

    if (sub === 'list') {
      var repoFilter = optionValue(rest, ['-R', '--repo'])
      var codespaces = await github.listCodespaces(repoFilter)
      if (!codespaces.length) return '没有可管理的 Codespace。'
      return codespaces.map(function (item) {
        return [item.name, item.state || 'Unknown', item.repository && item.repository.full_name || '未知仓库'].join('\t') +
          (item.web_url ? '\n  Web: ' + item.web_url : '') +
          '\n  SSH: gh codespace ssh -c ' + item.name
      }).join('\n')
    }

    if (sub === 'create') {
      var repo = optionValue(rest, ['-r', '--repo']) || positionalValue(rest)
      var branch = optionValue(rest, ['-b', '--branch'])
      if (!repo) throw new Error('用法：gh codespace create -r owner/repo [-b 分支]')
      var created = await github.createCodespace(repo, branch)
      return 'Codespace 创建请求已提交：' + (created.display_name || created.name || repo) +
        (created.state ? ' (' + created.state + ')' : '') +
        (created.name ? '\nSSH: gh codespace ssh -c ' + created.name : '')
    }

    if (sub === 'start' || sub === 'stop' || sub === 'delete' || sub === 'ssh') {
      var name = optionValue(rest, ['-c', '--codespace']) || positionalValue(rest)
      if (!name) throw new Error('用法：gh codespace ' + sub + ' -c 名称')
      if (sub === 'ssh') return github.copyCodespaceSsh(name)
      if (sub === 'delete') {
        var deleted = await github.deleteCodespace(name)
        return deleted.cancelled ? '已取消删除。' : '已删除 Codespace：' + deleted.name
      }
      var result = sub === 'start' ? await github.startCodespace(name) : await github.stopCodespace(name)
      return 'Codespace ' + result.name + '：' + (result.state || (sub === 'start' ? '启动请求已提交' : '停止请求已提交'))
    }

    throw new Error('未知 Codespaces 子命令：' + (sub || '') + '\n可用：list / create / start / stop / delete / ssh')
  }

  /* ---------------- 主分发 ---------------- */

  async function runCommand(raw) {
    var tokens = tokenize(raw)
    if (!tokens.length) return ''
    var cmd = tokens[0]

    if (cmd === 'help') return HELP
    if (cmd === 'pwd') return cwd
    if (cmd === 'ls') return cmdLs(tokens.slice(1))
    if (cmd === 'cd') {
      var p = normalizePath(tokens[1] || ROOT)
      var st = await statSafe(p)
      if (!st) throw new Error('目录不存在：' + p)
      if (!st.isDirectory()) throw new Error('不是目录：' + p)
      cwd = p
      syncPath()
      return ''
    }
    if (cmd === 'cat') {
      if (!tokens[1]) throw new Error('用法：cat <文件>')
      return readText(normalizePath(tokens[1]))
    }
    if (cmd === 'write') {
      if (!tokens[1]) throw new Error('用法：write <文件> <文本>')
      var wp = normalizePath(tokens[1])
      var content = tokens.slice(2).join(' ')
      await writeText(wp, content)
      return '已写入 ' + wp + '（' + content.length + ' 字符）'
    }
    if (cmd === 'echo') {
      var gt = tokens.indexOf('>')
      if (gt < 0 || gt === tokens.length - 1) throw new Error('用法：echo <文本> > <文件>')
      var ep = normalizePath(tokens[gt + 1])
      var text = tokens.slice(1, gt).join(' ') + '\n'
      await writeText(ep, text)
      return '已写入 ' + ep + '（' + text.length + ' 字符）'
    }
    if (cmd === 'mkdir') {
      if (!tokens[1]) throw new Error('用法：mkdir <目录>')
      var mp = normalizePath(tokens[1])
      await ensureDir(mp)
      return '已创建目录：' + mp
    }
    if (cmd === 'touch') {
      if (!tokens[1]) throw new Error('用法：touch <文件>')
      var tp = normalizePath(tokens[1])
      if (!(await exists(tp))) await writeText(tp, '')
      return ''
    }
    if (cmd === 'rm') return cmdRm(tokens.slice(1))
    if (cmd === 'sha1') {
      var data = new TextEncoder().encode(tokens.slice(1).join(' '))
      return await sha1Hex(data)
    }
    if (cmd === 'git') return cmdGit(tokens.slice(1))
    if (cmd === 'gh') return cmdGitHub(tokens.slice(1))
    if (cmd === 'clear') {
      if (outputEl) outputEl.innerHTML = ''
      return ''
    }
    throw new Error('未知命令：' + cmd + '（输入 help 查看可用命令）')
  }

  var api = {
    open: function () {
      return ensureInit().then(function () {
        if (!welcomeShown) { welcomeShown = true; welcome() }
        syncPath()
        return true
      })
    },
    exec: async function (raw) {
      var text = String(raw == null ? '' : raw).trim()
      if (!text) return ''
      await ensureInit()
      showCommand(text)
      history.push(text)
      if (history.length > 200) history.shift()
      histIdx = history.length
      var out = ''
      var failed = false
      try {
        out = await runCommand(text)
      } catch (e) {
        failed = true
        out = '× ' + (e && e.message ? e.message : String(e))
      }
      if (failed) line(out, 'wb-err')
      else if (out) printLines(out)
      syncPath()
      return out
    },
    historyKey: function (key) {
      var input = byId('terminal-input') || byId('input')
      if (!input) return false
      if (key === 'ArrowUp') {
        if (histIdx > 0) {
          histIdx--
          input.value = history[histIdx] || ''
          input.dispatchEvent(new Event('input', { bubbles: true }))
        }
        return true
      }
      if (key === 'ArrowDown') {
        if (histIdx < history.length - 1) {
          histIdx++
          input.value = history[histIdx] || ''
        } else {
          histIdx = history.length
          input.value = ''
        }
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      }
      return false
    },
    clear: function () { if (outputEl) outputEl.innerHTML = '' },
    cwd: function () { return cwd },
    /* ---- 供 AI 工具调用（工作模式）使用的结构化接口 ---- */
    ensure: function () { return ensureInit() },
    readFile: async function (path) {
      await ensureInit()
      if (!path) throw new Error('缺少文件路径')
      return await readText(normalizePath(path))
    },
    writeFile: async function (path, content) {
      await ensureInit()
      if (!path) throw new Error('缺少文件路径')
      var p = normalizePath(path)
      var text = content == null ? '' : String(content)
      await writeText(p, text)
      return '已写入 ' + p + '（' + text.length + ' 字符）'
    },
    listFiles: async function (path) {
      await ensureInit()
      return await cmdLs([path || '.'])
    },
    deletePath: async function (path, recursive) {
      await ensureInit()
      if (!path) throw new Error('缺少路径')
      var args = [path]
      if (recursive) args.push('-r')
      return await cmdRm(args)
    },
    mkdir: async function (path) {
      await ensureInit()
      if (!path) throw new Error('缺少目录路径')
      var p = normalizePath(path)
      await pfs.mkdir(p, { recursive: true })
      return '已创建目录 ' + p
    }
  }

  window.Workspace = api
})()
