/* meilin 资料库：收集 AI 生成的代码块 / Markdown 文件，支持预览、下载、重命名、删除
 *
 * 存储：localStorage key "files"，条目结构
 *   { id, name, kind: 'code'|'markdown'|'text', lang, content, size, hash, at, auto, chatTitle }
 * 去重：内容 FNV-1a hash 相同则跳过。
 * 对外挂 globalThis.Library。app.js 负责调用与面板渲染。
 */
(function () {
  'use strict'

  var MAX_AUTO = 200 * 1024 // 自动收集单文件上限 200KB

  function lsGet() {
    try { return JSON.parse(localStorage.getItem('files')) || [] } catch (e) { return [] }
  }
  function lsSet(list) {
    try { localStorage.setItem('files', JSON.stringify(list)) } catch (e) {}
  }
  function hash(s) {
    var h = 0x811c9dc5
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
    return h.toString(36)
  }
  function uid() {
    return 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  }

  // 语言 → 扩展名 / 归类
  var LANG_EXT = {
    javascript: 'js', js: 'js', jsx: 'jsx', typescript: 'ts', ts: 'ts', tsx: 'tsx',
    python: 'py', py: 'py', java: 'java', c: 'c', cpp: 'cpp', csharp: 'cs', cs: 'cs',
    go: 'go', rust: 'rs', php: 'php', ruby: 'rb', sql: 'sql', shell: 'sh', bash: 'sh',
    sh: 'sh', json: 'json', yaml: 'yml', yml: 'yml', toml: 'toml', xml: 'xml',
    html: 'html', css: 'css', scss: 'scss', less: 'less', markdown: 'md', md: 'md',
    kotlin: 'kt', swift: 'swift', dart: 'dart', lua: 'lua', perl: 'pl', r: 'r',
    scala: 'scala', dockerfile: 'dockerfile', diff: 'diff', graphql: 'graphql'
  }
  var CODE_LANGS = Object.keys(LANG_EXT)

  function kindOf(lang) {
    var k = String(lang || '').toLowerCase()
    if (k === 'markdown' || k === 'md') return 'markdown'
    if (CODE_LANGS.indexOf(k) >= 0) return 'code'
    return 'text'
  }

  /* 从 Markdown 原文抽取围栏代码块（跳过未闭合围栏） */
  function extractCodeBlocks(md) {
    var out = []
    var re = /^```([\w+#.-]*)[^\n]*\n([\s\S]*?)^```[ \t]*$/gm
    var m
    while ((m = re.exec(md)) !== null) {
      var lang = (m[1] || '').toLowerCase()
      var content = m[2].replace(/\n$/, '')
      if (!content.trim()) continue
      out.push({ lang: lang, content: content, kind: kindOf(lang) })
    }
    return out
  }

  function slug(s, n) {
    return String(s || '').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, n || 24) || 'chat'
  }

  var Library = {
    list: function () { return lsGet() },
    count: function () { return lsGet().length },

    /**
     * 保存文件。opts: {name, content, lang, kind, auto, chatTitle}
     * 同名自动加序号；内容 hash 重复返回已存在条目（不重复入库）。
     */
    add: function (opts) {
      var content = String(opts.content || '')
      if (!content.trim()) return null
      if (opts.auto && content.length > MAX_AUTO) return null
      var h = hash(content)
      var list = lsGet()
      var dup = null
      list.forEach(function (f) { if (f.hash === h) dup = f })
      if (dup) return dup
      var kind = opts.kind || kindOf(opts.lang)
      var ext = LANG_EXT[String(opts.lang || '').toLowerCase()] || (kind === 'markdown' ? 'md' : (kind === 'code' ? 'txt' : 'txt'))
      var base = opts.name || (slug(opts.chatTitle) + '-' + (opts.lang || 'file') + '.' + ext)
      var name = base
      var i = 1
      var dot = base.lastIndexOf('.')
      while (list.some(function (f) { return f.name.toLowerCase() === name.toLowerCase() })) {
        name = dot > 0
          ? base.slice(0, dot) + '-' + (++i) + base.slice(dot)
          : base + '-' + (++i)
      }
      var file = {
        id: uid(), name: name, kind: kind, lang: opts.lang || '',
        content: content, size: content.length, hash: h,
        at: Date.now(), auto: !!opts.auto, chatTitle: opts.chatTitle || ''
      }
      list.unshift(file)
      lsSet(list)
      return file
    },

    /** 自动收集一条助手回复里的代码块；返回新增数量 */
    collectFromAssistant: function (mdText, chatTitle) {
      var blocks = Library.extractCodeBlocks(mdText)
      var added = 0
      var self = this
      blocks.forEach(function (b) {
        var h = hash(b.content)
        if (self.has(h)) return
        var f = self.add({ lang: b.lang, content: b.content, kind: b.kind, auto: true, chatTitle: chatTitle })
        if (f && f.hash === h) added++
      })
      return added
    },

    has: function (h) { return lsGet().some(function (f) { return f.hash === h }) },

    get: function (id) { return lsGet().filter(function (f) { return f.id === id })[0] || null },
    remove: function (id) { lsSet(lsGet().filter(function (f) { return f.id !== id })) },
    rename: function (id, name) {
      name = String(name || '').trim()
      if (!name) return false
      var list = lsGet()
      var f = list.filter(function (x) { return x.id === id })[0]
      if (!f) return false
      f.name = name
      lsSet(list)
      return true
    },
    clear: function () { lsSet([]) },

    /** 触发浏览器下载 */
    download: function (id) {
      var f = this.get(id)
      if (!f) return false
      var blob = new Blob([f.content], { type: 'text/plain;charset=utf-8' })
      var url = URL.createObjectURL(blob)
      var a = document.createElement('a')
      a.href = url
      a.download = f.name || 'file.txt'
      document.body.appendChild(a)
      a.click()
      setTimeout(function () { a.remove(); URL.revokeObjectURL(url) }, 400)
      return true
    },

    extractCodeBlocks: extractCodeBlocks,
    kindOf: kindOf
  }

  globalThis.Library = Library
})()
