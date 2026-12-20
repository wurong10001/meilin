/* meilin 插件运行时（实验功能）
 *
 * 插件 = 一段 JS 源码，在 new Function 沙箱里执行：
 *   function init(api) { ... }   —— 插件导出 init 函数，装载时调用
 * 存储：localStorage key "plugins"，条目 { id, name, desc, code, enabled, at }
 * 对外挂 globalThis.Plugins。宿主在合适时机调用 Plugins.fire(...)。
 */
(function () {
  'use strict'

  function lsGet() {
    try { return JSON.parse(localStorage.getItem('plugins')) || [] } catch (e) { return [] }
  }
  function lsSet(list) {
    try { localStorage.setItem('plugins', JSON.stringify(list)) } catch (e) {}
  }
  function uid() {
    return 'pl' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  }

  // 钩子登记表：事件名 → [{pluginId, fn}]
  var hooks = {}
  // 插件注入的 UI 挂载点：id → {el, pluginId}
  var composerButtons = []
  var messageActions = []

  /* 系统插件（来自仓库 plugins/ 目录，由 public/system-plugins.js 注入）
   * 启动时强制安装并保持启用，运行时拒绝停用/卸载，UI 也不提供删除入口。 */
  var SYSTEM_PREFIX = 'sys:'

  function systemDefs() {
    var arr = (typeof globalThis !== 'undefined' && globalThis.MEILIN_SYSTEM_PLUGINS) || []
    return Array.isArray(arr) ? arr : []
  }
  function systemEntryId(def) {
    return SYSTEM_PREFIX + (def && (def.id || def.name) || '')
  }
  function isSystemEntry(p) {
    return !!(p && (p.system === true || String(p.id || '').indexOf(SYSTEM_PREFIX) === 0))
  }

  var Plugins = {
    list: function () { return lsGet() },
    count: function () { return lsGet().length },
    enabledCount: function () { return lsGet().filter(function (p) { return p.enabled }).length },
    /** 是否为系统插件（强制安装、不可停用/卸载） */
    isSystem: function (id) {
      var p = lsGet().filter(function (x) { return x.id === id })[0]
      return isSystemEntry(p)
    },
    /** 将仓库内置的系统插件同步进本地存储（强制启用；已移除的系统插件清理掉） */
    syncSystem: function () {
      var list = lsGet()
      var defs = systemDefs()
      var known = {}
      var systemCodes = {}
      var next = []
      defs.forEach(function (def, index) {
        var id = systemEntryId(def)
        if (known[id]) return
        known[id] = true
        if (def.code) systemCodes[String(def.code).trim()] = true
        var old = list.filter(function (p) { return p.id === id })[0]
        next.push({
          id: id,
          name: def.name || (old && old.name) || def.id || '系统插件',
          desc: def.desc || (old && old.desc) || '',
          code: String(def.code || ''),
          enabled: true,
          system: true,
          at: (old && old.at) || Date.now() + index
        })
      })
      list.forEach(function (p) {
        if (known[p.id]) return
        // 以前是系统插件但现在仓库里已不存在：移除；用户插件保留
        if (isSystemEntry(p)) return
        // 与系统插件源码相同的旧手动安装版本：移除，避免重复加载
        if (systemCodes[String(p.code || '').trim()]) return
        next.push(p)
      })
      lsSet(next)
      return next
    },

    /** 插件注册的工具（供模型调用）；handler 为可选的执行函数（由插件实现） */
    tools: {
      register: function (toolDef, pluginId, handler) {
        var name = toolDef && toolDef.function && toolDef.function.name
        if (!name) return false
        var tools = Plugins._tools || (Plugins._tools = {})
        if (tools[name]) return false // 防止重复
        if (pluginId) toolDef.__pluginId = pluginId
        tools[name] = toolDef
        if (typeof handler === 'function') {
          Plugins._toolHandlers = Plugins._toolHandlers || {}
          Plugins._toolHandlers[name] = { pluginId: pluginId, fn: handler }
        }
        if (window.MeilinHost && MeilinHost.refreshTools) MeilinHost.refreshTools()
        return true
      },
      unregister: function (name) {
        var tools = Plugins._tools
        if (tools && tools[name]) {
          delete tools[name]
          if (Plugins._toolHandlers) delete Plugins._toolHandlers[name]
          if (window.MeilinHost && MeilinHost.refreshTools) MeilinHost.refreshTools()
          return true
        }
        return false
      },
      hasHandler: function (name) {
        return !!(Plugins._toolHandlers && Plugins._toolHandlers[name])
      },
      call: function (name, args, toolCall) {
        var h = Plugins._toolHandlers && Plugins._toolHandlers[name]
        if (!h) return Promise.reject(new Error('插件工具没有执行函数：' + name))
        return Promise.resolve().then(function () { return h.fn(args || {}, toolCall || {}) })
      },
      list: function () {
        var tools = Plugins._tools || {}
        return Object.keys(tools).map(function (name) {
          var t = tools[name]
          var copy = {}
          Object.keys(t).forEach(function (k) { if (k !== '__pluginId') copy[k] = t[k] })
          return copy
        })
      }
    },

    /** 安装插件源码；返回 {ok, id|error} */
    install: function (code, meta) {
      code = String(code || '')
      if (!code.trim()) return { ok: false, error: '代码为空' }
      if (code.length > 200 * 1024) return { ok: false, error: '代码过大（>200KB）' }
      var name = (meta && meta.name) || ''
      var desc = (meta && meta.desc) || ''
      // 尝试从源码注释里抓 @name / @description
      var m = code.match(/@(?:name|plugin-name)\s+([^\n*]+)/)
      if (!name && m) name = m[1].trim()
      m = code.match(/@(?:description|desc)\s+([^\n*]+)/)
      if (!desc && m) desc = m[1].trim()
      if (!name) name = '插件 ' + new Date().toLocaleDateString()
      var p = { id: uid(), name: name, desc: desc, code: code, enabled: true, system: false, at: Date.now() }
      // 先试运行，出错不落盘
      var r = Plugins._run(p)
      if (!r.ok) return { ok: false, error: r.error }
      var list = lsGet(); list.unshift(p); lsSet(list)
      return { ok: true, id: p.id }
    },

    uninstall: function (id) {
      var list = lsGet()
      var target = list.filter(function (x) { return x.id === id })[0]
      if (isSystemEntry(target)) return false // 系统插件禁止卸载
      Plugins._detach(id)
      lsSet(list.filter(function (p) { return p.id !== id }))
      return true
    },

    setEnabled: function (id, on) {
      var list = lsGet()
      var p = list.filter(function (x) { return x.id === id })[0]
      if (!p) return false
      if (isSystemEntry(p)) {
        // 系统插件强制保持启用，忽略停用请求
        p.enabled = true
        p.system = true
        lsSet(list)
        return false
      }
      p.enabled = !!on
      lsSet(list)
      Plugins._detach(id)
      if (on) Plugins._run(p)
      return true
    },

    /** 启动时加载全部启用的插件（先强制同步系统插件） */
    boot: function () {
      Plugins.syncSystem()
      Plugins._detachAll()
      lsGet().forEach(function (p) { if (p.enabled || isSystemEntry(p)) Plugins._run(p) })
    },

    /** 宿主触发钩子：assistantDone / beforeSend / messageRender */
    fire: function (event, payload) {
      var arr = hooks[event] || []
      arr.forEach(function (h) {
        try { h.fn(payload) } catch (e) { console.warn('[plugin hook]', event, e) }
      })
    },

    /** 插件 UI 挂载点查询（app.js 渲染时调用） */
    getComposerButtons: function () { return composerButtons.slice() },
    getMessageActions: function () { return messageActions.slice() },

    /* ---- 内部 ---- */
    _run: function (p) {
      try {
        var factory = new Function('"use strict"; return (' + p.code + ')')
        var mod = factory()
        var init = mod && typeof mod.init === 'function' ? mod.init
          : (typeof mod === 'function' ? mod : null)
        if (!init) return { ok: false, error: '插件需导出 init(api) 函数或整体为函数' }
        init(Plugins._api(p.id))
        return { ok: true }
      } catch (e) {
        return { ok: false, error: (e && e.message) || String(e) }
      }
    },

    _detach: function (id) {
      Object.keys(hooks).forEach(function (ev) {
        hooks[ev] = hooks[ev].filter(function (h) { return h.pluginId !== id })
      })
      composerButtons = composerButtons.filter(function (b) { return b.pluginId !== id })
      messageActions = messageActions.filter(function (a) { return a.pluginId !== id })
      if (Plugins._tools) {
        Object.keys(Plugins._tools).forEach(function (name) {
          if (Plugins._tools[name].__pluginId === id) delete Plugins._tools[name]
        })
      }
      if (Plugins._toolHandlers) {
        Object.keys(Plugins._toolHandlers).forEach(function (name) {
          if (Plugins._toolHandlers[name].pluginId === id) delete Plugins._toolHandlers[name]
        })
      }
    },
    _detachAll: function () {
      hooks = {}; composerButtons = []; messageActions = []; Plugins._tools = {}; Plugins._toolHandlers = {}
    },

    _api: function (pluginId) {
      return {
        version: 1,
        toast: function (msg) {
          if (window.MeilinHost && MeilinHost.toast) MeilinHost.toast(String(msg))
        },
        files: {
          add: function (opts) {
            if (!window.Library) return null
            return Library.add({
              name: opts && opts.name, content: opts && opts.content,
              lang: opts && opts.lang, kind: opts && opts.kind,
              auto: false, chatTitle: (opts && opts.chatTitle) || '插件'
            })
          },
          list: function () { return window.Library ? Library.list() : [] }
        },
        on: {
          assistantDone: function (fn) { Plugins._on('assistantDone', pluginId, fn) },
          beforeSend: function (fn) { Plugins._on('beforeSend', pluginId, fn) },
          messageRender: function (fn) { Plugins._on('messageRender', pluginId, fn) }
        },
        ui: {
          composerButton: function (opts) {
            composerButtons.push({
              pluginId: pluginId, id: opts.id || ('cb' + Date.now()),
              label: opts.label || '插件', title: opts.title || '',
              onClick: opts.onClick
            })
            if (window.MeilinHost && MeilinHost.refreshComposer) MeilinHost.refreshComposer()
          },
          messageAction: function (opts) {
            messageActions.push({
              pluginId: pluginId, id: opts.id || ('ma' + Date.now()),
              label: opts.label || '插件', title: opts.title || '',
              role: opts.role || 'assistant', onClick: opts.onClick
            })
            if (window.MeilinHost && MeilinHost.refreshMessages) MeilinHost.refreshMessages()
          }
        },
        tools: {
          /** 注册工具供模型调用（聊天/工作模式均可）；handler(args, toolCall) 执行工具 */
          register: function (toolDef, handler) { return Plugins.tools.register(toolDef, pluginId, handler) },
          /** 注销工具 */
          unregister: function (name) { return Plugins.tools.unregister(name) },
          /** 获取所有插件注册的工具 */
          list: function () { return Plugins.tools.list() }
        }
      }
    },

    _on: function (event, pluginId, fn) {
      if (typeof fn !== 'function') return
      ;(hooks[event] = hooks[event] || []).push({ pluginId: pluginId, fn: fn })
    }
  }

  /* 内置示例插件：消息字数统计（首次启动自动安装，卸载后不再重装） */
  var EXAMPLE_CODE =
'({\n' +
'  name: "消息字数统计",\n' +
'  description: "示例插件：AI 回复完成后 toast 显示字数与行数",\n' +
'  init: function (api) {\n' +
'    api.on.assistantDone(function (msg) {\n' +
'      var text = (msg && msg.content) || ""\n' +
'      var lines = text ? text.split("\\n").length : 0\n' +
'      api.toast("本次回复 " + text.length + " 字 / " + lines + " 行")\n' +
'    })\n' +
'    api.ui.messageAction({\n' +
'      id: "wordcount", label: "字数", title: "统计这条消息字数",\n' +
'      role: "assistant",\n' +
'      onClick: function (m) { api.toast((String(m.content || "")).length + " 字") }\n' +
'    })\n' +
'  }\n' +
'})'

  Plugins.ensureExample = function () {
    try {
      var done = localStorage.getItem('plugins.exampleInstalled')
      if (done) return
      var r = Plugins.install(EXAMPLE_CODE, { name: '消息字数统计（示例）', desc: '演示插件钩子：回复完成统计字数' })
      if (r.ok) localStorage.setItem('plugins.exampleInstalled', '1')
    } catch (e) {}
  }

  globalThis.Plugins = Plugins
})()
