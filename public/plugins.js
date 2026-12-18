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

  var Plugins = {
    list: function () { return lsGet() },
    count: function () { return lsGet().length },
    enabledCount: function () { return lsGet().filter(function (p) { return p.enabled }).length },

    /** 插件注册的工具（供模型调用） */
    tools: {
      register: function (toolDef, pluginId) {
        var name = toolDef && toolDef.function && toolDef.function.name
        if (!name) return false
        var tools = Plugins._tools || (Plugins._tools = {})
        if (tools[name]) return false // 防止重复
        if (pluginId) toolDef.__pluginId = pluginId
        tools[name] = toolDef
        if (window.MeilinHost && MeilinHost.refreshTools) MeilinHost.refreshTools()
        return true
      },
      unregister: function (name) {
        var tools = Plugins._tools
        if (tools && tools[name]) { delete tools[name]; if (window.MeilinHost && MeilinHost.refreshTools) MeilinHost.refreshTools(); return true }
        return false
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
      var p = { id: uid(), name: name, desc: desc, code: code, enabled: true, at: Date.now() }
      // 先试运行，出错不落盘
      var r = Plugins._run(p)
      if (!r.ok) return { ok: false, error: r.error }
      var list = lsGet(); list.unshift(p); lsSet(list)
      return { ok: true, id: p.id }
    },

    uninstall: function (id) {
      Plugins._detach(id)
      lsSet(lsGet().filter(function (p) { return p.id !== id }))
    },

    setEnabled: function (id, on) {
      var list = lsGet()
      var p = list.filter(function (x) { return x.id === id })[0]
      if (!p) return false
      p.enabled = !!on
      lsSet(list)
      Plugins._detach(id)
      if (on) Plugins._run(p)
      return true
    },

    /** 启动时加载全部启用的插件 */
    boot: function () {
      Plugins._detachAll()
      lsGet().forEach(function (p) { if (p.enabled) Plugins._run(p) })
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
    },
    _detachAll: function () {
      hooks = {}; composerButtons = []; messageActions = []; Plugins._tools = {}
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
          /** 注册工具供模型调用（工作模式） */
          register: function (toolDef) { return Plugins.tools.register(toolDef, pluginId) },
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
