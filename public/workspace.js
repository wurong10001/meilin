/* meilin 工作台：浏览器内虚拟文件系统 + Git 增量缓存 + 工具命令
 *
 * 依赖（index.html 中按顺序先加载）：
 *   /vendor/workbench.js —— 打包好的 isomorphic-git / LightningFS（IndexedDB 持久化 fs）
 *   /wasm/sha1.wasm      —— MoonBit 编译的 wasm32 SHA-1 模块（按需加载）
 *   /wasm/bash.wasm      —— MoonBit 编译的 wasm32 shell 解析器（管道/重定向/引号/$ 展开）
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

  /* ---------------- 终端画面（xterm.js 渲染） ---------------- */
  var term = null
  var fitAddon = null

  function termColors() {
    // 从主题变量取前景/提示色，落到 xterm theme
    var css = null
    try { css = getComputedStyle(document.documentElement) } catch (e) {}
    function pick(name, fallback) {
      var v = css ? css.getPropertyValue(name).trim() : ''
      return v || fallback
    }
    return {
      fg: pick('--fg', '#e8e8e8'),
      accent: pick('--accent', '#4da3ff'),
      muted: pick('--muted', '#9a9a9a'),
      danger: pick('--danger', '#ff6b6b')
    }
  }

  function ensureTerm() {
    if (term) return term
    var host = byId('wb-terminal')
    if (!host || !window.Terminal) return null
    var c = termColors()
    term = new window.Terminal({
      convertEol: true,
      disableStdin: true,
      allowTransparency: true,
      scrollback: 3000,
      fontSize: 13,
      lineHeight: 1.35,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
      cursorBlink: false,
      theme: {
        background: 'rgba(0,0,0,0)',
        foreground: c.fg,
        cursor: 'rgba(0,0,0,0)',
        selectionBackground: c.accent
      }
    })
    if (window.FitAddon) {
      // xterm-addon-fit 的 UMD 包挂的是 {FitAddon: class}，真正构造函数在 .FitAddon 上
      var FitAddonCtor = typeof window.FitAddon === 'function' ? window.FitAddon : window.FitAddon.FitAddon
      if (typeof FitAddonCtor === 'function') {
        fitAddon = new FitAddonCtor()
        term.loadAddon(fitAddon)
      }
    }
    term.open(host)
    return term
  }

  function fitTerm() {
    try {
      if (fitAddon && term && term.element) fitAddon.fit()
    } catch (e) {}
  }

  // 旧代码用 wb-* cls 名区分颜色，这里翻成 ANSI 转义
  var CLS_ANSI = {
    'wb-err': '\u001b[31m',
    'wb-dim': '\u001b[90m',
    'wb-title': '\u001b[1m',
    'wb-cmd': '',
    'wb-prompt': ''
  }

  function line(text, cls) {
    if (!term) return
    var s = String(text == null ? '' : text)
    var ansi = CLS_ANSI[cls || ''] || ''
    var c = termColors()
    if (cls === 'wb-cmd') return // 命令回显由 showCommand 统一输出
    if (term) {
      var out = ansi ? ansi + s + '\u001b[0m' : s
      term.write(out + '\r\n')
    }
  }

  function printLines(text) {
    if (!term) return
    var s = String(text == null ? '' : text)
    if (s === '') { term.write('\r\n'); return }
    term.write(s + '\r\n')
  }

  function showCommand(text) {
    if (!term) return
    var c = termColors()
    term.write('\r\n' + '\u001b[1;36m' + cwd + ' >\u001b[0m ' + String(text) + '\r\n')
  }

  function welcome() {
    if (!term) return
    var c = termColors()
    term.write('\r\n\u001b[1m' + 'meilin 工作模式 · 虚拟文件系统 /workspace（IndexedDB 本地持久化）' + '\u001b[0m\r\n')
    term.write('\u001b[90m输入 help 查看命令；支持管道 |、重定向 < > >> 2>、$ 变量与 && || 链式执行。\u001b[0m\r\n')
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
      ensureTerm()
      pathEl = byId('wb-path')
      bindDom()
      syncPath()
      fitTerm()
      return api
    })()
    return initPromise
  }

  function bindDom() {
    if (domBound) return
    domBound = true
    var clearBtn = byId('wb-clear')
    if (clearBtn) clearBtn.onclick = function () {
      if (term) term.clear()
      line('已清屏。输入 help 查看命令。', 'wb-dim')
    }
    // 面板尺寸变化（侧滑动画、横竖屏、窗口缩放）后重算 xterm 行列
    var fitTimer = null
    window.addEventListener('resize', function () {
      if (fitTimer) clearTimeout(fitTimer)
      fitTimer = setTimeout(fitTerm, 120)
    })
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
    '可用命令（支持管道 |、重定向 < > >> 2>、引号、$ 变量、; && || 链式执行）：',
    '  help                    显示本帮助',
    '  pwd                     当前目录',
    '  ls [路径]               列出目录内容',
    '  cd [路径]               切换目录（默认 /workspace）',
    '  cat <文件…>             查看文本文件（无参数时读管道输入）',
    '  echo [文本]             输出文本（> 写入文件，>> 追加，-n 不换行）',
    '  grep [-inv] <词> [文件] 过滤行（-i 忽略大小写 -v 反选 -n 行号）',
    '  wc [-lwc] [文件]        统计行/词/字符数',
    '  head/tail [-n N] [文件] 取开头/末尾 N 行',
    '  sort / uniq [-c]        排序 / 合并相邻重复行',
    '  write <文件> <文本>     写入文本（覆盖，自动建父目录）',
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
    '  gh codespace ssh -c 名称 [命令]          连接 Codespace 执行命令（无命令时复制本机 SSH 命令）',
    '  ssh [user@]host [-p 端口] <命令>         远程执行（MoonBit wasm SSH 协议栈，需中继）',
    '  clear                   清屏',
    '示例：',
    '  ls | grep .js | wc -l',
    '  echo hello > a.txt && cat a.txt >> b.txt',
    '  sha1 "$(cat note.txt)"'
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
      if (sub === 'ssh') {
        // gh codespace ssh -c 名称 [命令...]：有命令时走 Codespace 中继真连
        var csName = optionValue(rest, ['-c', '--codespace'])
        var csPositionals = []
        for (var j = 0; j < rest.length; j++) {
          if (rest[j] === '-c' || rest[j] === '--codespace') { j++; continue }
          if (rest[j].indexOf('-') === 0) continue
          csPositionals.push(rest[j])
        }
        if (!csName) csName = csPositionals.shift()
        if (!csName) throw new Error('用法：gh codespace ssh -c 名称 <命令>')
        var csCommand = csPositionals.join(' ')
        // 无传输层或无命令时回退到「复制本机 SSH 命令」
        var meilinSsh = window.MeilinSSH
        if (!csCommand || !meilinSsh || !meilinSsh.execCodespace) {
          return github.copyCodespaceSsh(csName)
        }
        var ghToken = ''
        try { ghToken = window.localStorage.getItem('githubToken') || '' } catch (e) {}
        if (!ghToken) throw new Error('请在工作台先登录 GitHub（页面右上角登录状态行）')
        if (term) term.write('\u001b[90m' + '连接 Codespace ' + csName + ' …' + '\u001b[0m\r\n')
        var csCollected = []
        var csResult = await meilinSsh.execCodespace({
          code: csName,
          token: ghToken,
          command: csCommand,
          onOut: function (text) {
            if (term) term.write(text)
            csCollected.push(text)
          },
          onInfo: function (msg) {
            if (term && msg) term.write('\u001b[90m' + msg + '\u001b[0m\r\n')
          },
        })
        var csOut = csCollected.join('')
        if (csResult.status === 4) {
          throw new Error(csResult.out ? csResult.out : 'SSH 协议错误')
        }
        if (csResult.status === 5) {
          throw new Error('Codespace 连接失败（' + csName + '）' + (csResult.msg ? '：' + csResult.msg : ''))
        }
        if (term) term.write('\r\n\u001b[90m' + '退出码 ' + csResult.exit + '\u001b[0m\r\n')
        return csOut
      }
      if (sub === 'delete') {
        var deleted = await github.deleteCodespace(name)
        return deleted.cancelled ? '已取消删除。' : '已删除 Codespace：' + deleted.name
      }
      var result = sub === 'start' ? await github.startCodespace(name) : await github.stopCodespace(name)
      return 'Codespace ' + result.name + '：' + (result.state || (sub === 'start' ? '启动请求已提交' : '停止请求已提交'))
    }

    throw new Error('未知 Codespaces 子命令：' + (sub || '') + '\n可用：list / create / start / stop / delete / ssh')
  }

  /* ssh [user@]host [-p port] <command...>：走 wasm SSH 协议栈 + WS 中继 */
  async function cmdSsh(args) {
    var meilinSsh = window.MeilinSSH
    if (!meilinSsh) throw new Error('SSH 功能未加载（缺少 /ssh.js）')

    // 解析参数
    var user = ''
    var host = ''
    var port = 22
    var rest = []
    for (var i = 0; i < args.length; i++) {
      var a = args[i]
      if (a === '-p') {
        var np = parseInt(args[i + 1], 10)
        if (!np || np <= 0 || np > 65535) throw new Error('非法端口：' + args[i + 1])
        port = np
        i++
      } else if (a.indexOf('-p') === 0 && a.length > 2) {
        port = parseInt(a.slice(2), 10)
        if (!port) throw new Error('非法端口：' + a)
      } else if (rest.length === 0 && a.indexOf('@') > 0) {
        var at = a.indexOf('@')
        user = a.slice(0, at)
        host = a.slice(at + 1)
      } else if (rest.length === 0 && !host && a.indexOf('-') !== 0) {
        host = a
      } else {
        rest.push(a)
      }
    }
    var command = rest.join(' ')
    // 引号重建：终端解析时去掉了引号，远程命令需要还原带空格/引号的参数
    var requote = function (a) {
      if (/[\s"'\\]/.test(a)) return '"' + a.replace(/(["\\])/g, '\\$1') + '"'
      return a
    }
    command = rest.map(requote).join(' ')
    if (!host) {
      throw new Error('用法：ssh [user@]host [-p port] <command...>\n示例：ssh root@127.0.0.1 -p 2222 echo hello')
    }
    if (!user) {
      // 没有显式 user@ 时用本机用户名兜底
      user = 'root'
    }
    if (!command) {
      throw new Error('当前仅支持 exec 模式（执行单条命令），请给出要执行的命令。\n示例：ssh ' + (user === 'root' && !args.length ? 'root@' : '') + host + ' ls -la')
    }

    // 传输层可用性：先探测中继（CF Worker 部署不支持原始 TCP）
    var relay = await meilinSsh.probeRelay()
    if (relay === meilinSsh.RELAY_UNSUPPORTED) {
      throw new Error('此环境不支持 SSH：浏览器无法发起原始 TCP，需要 /api/ssh-tcp 中继（本地 node index.js 可用；Cloudflare Workers 不支持）')
    }

    // 密码：window.prompt（不落盘、不进历史）
    var password = ''
    try {
      password = window.prompt('SSH 密码（' + user + '@' + host + (port === 22 ? '' : ':' + port) + '）：', '')
    } catch (e) {}
    if (password == null) throw new Error('已取消')
    password = String(password || '')

    var c = termColors()
    if (term) term.write('\u001b[90m' + '连接 ' + user + '@' + host + ':' + port + ' …' + '\u001b[0m\r\n')

    var collected = []
    var result = await meilinSsh.exec({
      host: host,
      port: port,
      user: user,
      password: password,
      command: command,
      onOut: function (text) {
        // 实时回显（xterm.js 已处理 \r\n）
        if (term) term.write(text)
        collected.push(text)
      },
      onInfo: function (msg) {
        if (term && msg) term.write('\u001b[90m' + msg + '\u001b[0m\r\n')
      }
    })

    var out = collected.join('')
    if (result.status === 4) {
      throw new Error(result.out ? result.out : 'SSH 协议错误')
    }
    if (result.status === 5) {
      throw new Error('SSH 连接失败（' + host + ':' + port + '）')
    }
    if (term) term.write('\r\n\u001b[90m' + '退出码 ' + result.exit + '\u001b[0m\r\n')
    return out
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
      if (term) term.clear()
      return ''
    }
    throw new Error('未知命令：' + cmd + '（输入 help 查看可用命令）')
  }

  /* ---------------- wasm bash 解析器（MoonBit） ---------------- */
  // moonbit/bash 编译出的 wasm 只做语法解析；执行留在 JS（文件系统是异步的）。
  // 输出 JSON 计划：{ok, jobs:[{op, cmds:[{argv, in, out, append, err}]}]}

  var bashExports = null

  async function loadBash() {
    if (bashExports) return bashExports
    var res = await fetch('/wasm/bash.wasm')
    if (!res.ok) throw new Error('bash.wasm 加载失败（HTTP ' + res.status + '）')
    var mod = await WebAssembly.instantiate(await res.arrayBuffer(), {})
    bashExports = mod.instance ? mod.instance.exports : mod.exports
    return bashExports
  }

  function bashEnvString() {
    return 'HOME=' + ROOT + '\u0000PWD=' + cwd + '\u0000USER=meilin\u0000'
  }

  async function parseBash(raw) {
    var ex = await loadBash()
    var cmdBytes = new TextEncoder().encode(raw)
    var envBytes = new TextEncoder().encode(bashEnvString())
    var mem = function () { return new Uint8Array(ex.memory.buffer) }
    var srcPtr = ex.alloc(cmdBytes.length || 1)
    if (cmdBytes.length) mem().set(cmdBytes, srcPtr)
    var envPtr = ex.alloc(envBytes.length || 1)
    if (envBytes.length) mem().set(envBytes, envPtr)
    var cap = Math.max(16384, cmdBytes.length * 8 + 8192)
    for (var attempt = 0; attempt < 5; attempt++) {
      var outPtr = ex.alloc(cap)
      var n = ex.bash_parse(srcPtr, cmdBytes.length, envPtr, envBytes.length, outPtr, cap)
      if (n >= 0) {
        var json = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, outPtr, n))
        return JSON.parse(json)
      }
      cap *= 2
    }
    throw new Error('bash 计划过大')
  }

  /* ---------------- 管道执行器 ---------------- */

  async function readTextIfExists(p) {
    var st = await statSafe(p)
    if (!st) return null
    return readText(p)
  }

  // 切行前去掉行尾换行，避免 echo/cat 产生的幻影空行
  function splitLines(text) {
    var s = String(text == null ? '' : text)
    if (s.length && s.charAt(s.length - 1) === '\n') s = s.slice(0, -1)
    return s.length ? s.split('\n') : []
  }

  async function cmdCat(args, stdin) {
    if (!args.length) return stdin == null ? '' : stdin
    var parts = []
    for (var i = 0; i < args.length; i++) {
      var p = normalizePath(args[i])
      var st = await statSafe(p)
      if (!st) throw new Error('文件不存在：' + p)
      if (st.isDirectory()) throw new Error('是目录：' + p)
      parts.push(await readText(p))
    }
    return parts.join('')
  }

  function grepText(args, stdin) {
    var ignoreCase = false, invert = false, showNum = false, countOnly = false
    var pattern = null
    var files = []
    for (var i = 0; i < args.length; i++) {
      var a = args[i]
      if (a === '-i') ignoreCase = true
      else if (a === '-v') invert = true
      else if (a === '-n') showNum = true
      else if (a === '-c') countOnly = true
      else if (pattern == null) pattern = a
      else files.push(a)
    }
    if (pattern == null) throw new Error('用法：grep [-inv] < pattern> [文件…]')
    return [pattern, files, ignoreCase, invert, showNum, countOnly]
  }

  async function cmdGrep(args, stdin) {
    var g = grepText(args, stdin)
    var pattern = g[0], files = g[1], ignoreCase = g[2], invert = g[3], showNum = g[4], countOnly = g[5]
    var inputs = files.length ? await Promise.all(files.map(function (f) { return readText(normalizePath(f)) })) : [stdin == null ? '' : stdin]
    var needle = ignoreCase ? pattern.toLowerCase() : pattern
    var out = []
    for (var k = 0; k < inputs.length; k++) {
      var lines = String(inputs[k]).split('\n')
      var matched = 0
      for (var i = 0; i < lines.length; i++) {
        var l = lines[i]
        var hay = ignoreCase ? l.toLowerCase() : l
        var hit = hay.indexOf(needle) >= 0
        if (hit !== invert) {
          matched++
          if (!countOnly) out.push((showNum ? (i + 1) + ':' : '') + l)
        }
      }
      if (countOnly) out.push(String(matched))
    }
    return out.join('\n')
  }

  async function cmdWc(args, stdin) {
    var mode = 'all'
    var files = []
    args.forEach(function (a) {
      if (a === '-l') mode = 'lines'
      else if (a === '-w') mode = 'words'
      else if (a === '-c') mode = 'chars'
      else files.push(a)
    })
    var inputs = files.length ? await Promise.all(files.map(function (f) { return readText(normalizePath(f)) })) : [stdin == null ? '' : stdin]
    var lines = 0, words = 0, chars = 0
    inputs.forEach(function (t) {
      var s = String(t)
      chars += s.length
      lines += splitLines(s).length
      words += s.trim().length ? s.trim().split(/\s+/).length : 0
    })
    if (mode === 'lines') return String(lines)
    if (mode === 'words') return String(words)
    if (mode === 'chars') return String(chars)
    return lines + ' ' + words + ' ' + chars
  }

  async function cmdHeadTail(args, stdin, which) {
    var n = 10
    var files = []
    for (var i = 0; i < args.length; i++) {
      var a = args[i]
      if (a === '-n' && i + 1 < args.length) { n = parseInt(args[++i], 10); if (!(n > 0)) n = 10 }
      else if (/^-n(\d+)$/.test(a)) n = parseInt(a.slice(2), 10)
      else files.push(a)
    }
    var inputs = files.length ? await Promise.all(files.map(function (f) { return readText(normalizePath(f)) })) : [stdin == null ? '' : stdin]
    var out = []
    inputs.forEach(function (t) {
      var lines = splitLines(t)
      var picked = which === 'head' ? lines.slice(0, n) : lines.slice(Math.max(0, lines.length - n))
      out.push(picked.join('\n'))
    })
    return out.join('\n')
  }

  function cmdSort(args, stdin) {
    var lines = splitLines(stdin)
    return lines.slice().sort(function (a, b) { return a.localeCompare(b) }).join('\n')
  }

  function cmdUniq(args, stdin) {
    var showCount = args.indexOf('-c') >= 0
    var lines = splitLines(stdin)
    var out = []
    var prev = null, count = 0
    for (var i = 0; i <= lines.length; i++) {
      var l = i < lines.length ? lines[i] : null
      if (l === prev) { count++ } else {
        if (prev !== null) out.push(showCount ? count + ' ' + prev : prev)
        prev = l; count = 1
      }
    }
    return out.join('\n')
  }

  function echoText(args) {
    var noNewline = args[0] === '-n'
    if (noNewline) args = args.slice(1)
    return args.join(' ') + (noNewline ? '' : '\n')
  }

  // 单条命令执行：argv + 标准输入，返回标准输出文本；抛错 = 非零退出
  async function runStage(argv, stdin) {
    if (!argv || !argv.length) return ''
    var cmd = argv[0]
    var args = argv.slice(1)

    if (cmd === 'help') return HELP
    if (cmd === 'true') return ''
    if (cmd === 'false') { var fe = new Error(''); fe.silent = true; throw fe }
    if (cmd === 'pwd') return cwd
    if (cmd === 'ls') return cmdLs(args)
    if (cmd === 'cat') return cmdCat(args, stdin)
    if (cmd === 'echo') return echoText(args)
    if (cmd === 'grep') return cmdGrep(args, stdin)
    if (cmd === 'wc') return cmdWc(args, stdin)
    if (cmd === 'head') return cmdHeadTail(args, stdin, 'head')
    if (cmd === 'tail') return cmdHeadTail(args, stdin, 'tail')
    if (cmd === 'sort') return cmdSort(args, stdin)
    if (cmd === 'uniq') return cmdUniq(args, stdin)
    if (cmd === 'cd') {
      var p = normalizePath(args[0] || ROOT)
      var st = await statSafe(p)
      if (!st) throw new Error('目录不存在：' + p)
      if (!st.isDirectory()) throw new Error('不是目录：' + p)
      cwd = p
      syncPath()
      return ''
    }
    if (cmd === 'write') {
      if (!args[0]) throw new Error('用法：write <文件> <文本>')
      var wp = normalizePath(args[0])
      var content = args.slice(1).join(' ')
      await writeText(wp, content)
      return '已写入 ' + wp + '（' + content.length + ' 字符）'
    }
    if (cmd === 'mkdir') {
      if (!args[0]) throw new Error('用法：mkdir <目录>')
      var mp = normalizePath(args[0])
      await ensureDir(mp)
      return '已创建目录：' + mp
    }
    if (cmd === 'touch') {
      if (!args[0]) throw new Error('用法：touch <文件>')
      var tp = normalizePath(args[0])
      if (!(await exists(tp))) await writeText(tp, '')
      return ''
    }
    if (cmd === 'rm') return cmdRm(args)
    if (cmd === 'sha1') {
      var data = new TextEncoder().encode(args.join(' '))
      return await sha1Hex(data)
    }
    if (cmd === 'git') return cmdGit(args)
    if (cmd === 'gh') return cmdGitHub(args)
    if (cmd === 'ssh') return cmdSsh(args)
    if (cmd === 'clear') {
      if (term) term.clear()
      return ''
    }
    throw new Error('未知命令：' + cmd + '（输入 help 查看可用命令）')
  }

  // 执行一条 pipeline：cmds[0].stdin 来自重定向或空，其余阶段吃上一阶段的输出
  async function runPipeline(cmds) {
    var stdin = ''
    var lastOut = ''
    for (var i = 0; i < cmds.length; i++) {
      var st = cmds[i]
      var input = ''
      if (st.in) {
        var rp = normalizePath(st.in)
        var rst = await statSafe(rp)
        if (!rst) throw new Error('文件不存在：' + rp)
        if (rst.isDirectory()) throw new Error('是目录：' + rp)
        input = await readText(rp)
      } else if (i > 0) {
        input = stdin
      }
      var out = ''
      var failed = null
      try {
        out = await runStage(st.argv, input)
      } catch (e) {
        failed = e
      }
      if (st.out) {
        var op = normalizePath(st.out)
        var prev = st.append ? (await readTextIfExists(op) || '') : ''
        await writeText(op, prev + out)
        out = ''
      }
      if (st.err) {
        var ep = normalizePath(st.err)
        var eprev = st.append ? (await readTextIfExists(ep) || '') : ''
        if (failed) await writeText(ep, eprev + '× ' + (failed && failed.message ? failed.message : String(failed)) + '\n')
        failed = null
      }
      if (failed) throw failed
      stdin = out
      lastOut = out
    }
    return lastOut
  }

  // 执行 wasm bash 解析出的整行计划（含 ; && || & 链式语义）
  async function runPlan(plan) {
    var prevOk = true
    for (var i = 0; i < plan.jobs.length; i++) {
      var job = plan.jobs[i]
      if (i > 0) {
        var op = plan.jobs[i - 1].op
        if (op === '&&' && !prevOk) continue
        if (op === '||' && prevOk) continue
      }
      try {
        var out = await runPipeline(job.cmds)
        prevOk = true
        if (out) printLines(String(out).replace(/\n$/, ''))
      } catch (e) {
        prevOk = false
        if (!e || !e.silent) line('× ' + (e && e.message ? e.message : String(e)), 'wb-err')
      }
    }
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
      var plan = null
      try {
        plan = await parseBash(text)
      } catch (e) {
        plan = null // wasm bash 不可用或解析异常：回落到旧的单词路径
      }
      if (plan && plan.ok === false) {
        line('× ' + (plan.error || '语法错误'), 'wb-err')
        syncPath()
        return ''
      }
      if (plan && plan.jobs && plan.jobs.length) {
        await runPlan(plan)
        syncPath()
        return ''
      }
      // 回落路径：无 wasm bash 时保持旧行为（单命令，输出返回给调用方）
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
    clear: function () { if (term) term.clear() },
    fit: function () { fitTerm() },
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
