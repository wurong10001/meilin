/* meilin 前端
 *
 * 顶栏模型下拉按分组显示：
 *   免费       —— 服务端配置的模型（Key 在 CF 环境变量，永远开放）
 *   提供商1/2… —— 用户自己在设置里添加并勾选接入的模型（浏览器直连）
 *
 * 前端代码里没有任何服务端 Key。
 */
(function () {
  'use strict'

  // Capture before user plugins boot so GitHub requests do not expose tokens to plugin fetch hooks.
  var githubFetch = window.fetch.bind(window)

  var LS = {
    get: function (k, def) {
      try {
        var v = localStorage.getItem(k)
        return v == null ? def : JSON.parse(v)
      } catch (e) {
        return def
      }
    },
    set: function (k, v) {
      try {
        localStorage.setItem(k, JSON.stringify(v))
      } catch (e) {}
    }
  }

  var state = {
    chats: LS.get('chats', []),
    activeId: null,
    settings: LS.get('settings', {
      serverModel: '',      // 免费模型
      temperature: 0.7,
      system: '',
      theme: 'system',
      thinkingEffort: 'medium', // 思考强度：off/low/medium/high
      libraryAuto: true,        // 自动收集 AI 回复中的代码块到资料库
      mode: 'chat',             // 模式：chat（聊天）/ workbench（工作模式：VFS + Git + 工具）
      webSearch: true,          // 聊天模式联网搜索开关（打开=向 AI 暴露 web_search 工具，是否调用由 AI 判断）
      richMedia: true           // 富媒体回复开关（允许 AI 输出 widget 可视化组件）
    }),
    providers: LS.get('providers', []),  // [{id,name,baseURL,apiKey,models:[勾选],fetched:[全部]}]
    active: LS.get('activeModel', { type: 'server', model: '' }), // {type:'server'|'provider', pid, model}
    streaming: false,
    ctrl: null,
    sendQueue: [],   // 等待发送的消息队列
    serverConfig: { model: '', hasKey: false, nimHasKey: false, nimModels: [], modelParams: {} }
  }

  var $ = function (id) { return document.getElementById(id) }
  var messagesEl = $('messages')
  var inputEl = $('input')

  /** 触屏设备上程序化 focus() 会自动弹出软键盘（输入法），
   *  所以「新建对话 / 删除对话 / 启动加载 / 切模式」这类非用户点输入框的场景，
   *  在触屏上跳过聚焦；桌面端保持原有的自动聚焦行为 */
  function isTouchDevice() {
    return ('ontouchstart' in window) ||
      (navigator.maxTouchPoints || 0) > 0 ||
      (window.matchMedia && window.matchMedia('(pointer: coarse)').matches)
  }
  function focusInputIfDesktop() {
    if (!isTouchDevice()) inputEl.focus()
  }

  var SVG_ICONS = {
    pin: '<path d="m16 3 5 5-4 1-4 4 1 5-2 2-3-6-6-3 2-2 5 1 4-4z"/><path d="m9 15-5 5"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/>',
    trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m19 6-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
    warning: '<path d="m10.3 3.9-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3.1l-8-14a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/>',
    code: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4M10 9l-2 2 2 2M14 9l2 2-2 2"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13l-2 2 2 2M15 13l2 2-2 2"/>',
    text: '<path d="M4 6V4h16v2M12 4v16M8 20h8"/>',
    puzzle: '<path d="M19 13h-2a2 2 0 1 0-2-2V9a2 2 0 0 0-2-2h-2V5a2 2 0 1 0-4 0v2H5a2 2 0 0 0-2 2v2h2a2 2 0 1 1 0 4H3v2a2 2 0 0 0 2 2h2v-2a2 2 0 1 1 4 0v2h2a2 2 0 0 0 2-2v-2h2a2 2 0 1 0 2-2Z"/>',
    pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
   terminal: '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>'
 }

  /** 获取工作模式工具列表（内置 + 插件注册） */
  function getWorkbenchTools() {
    var builtin = [
      {
        type: "function",
        function: {
          name: "readFile",
          description: "读取指定路径的文件内容",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "文件路径" }
            },
            required: ["path"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "writeFile",
          description: "将内容写入文件（覆盖写入）",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "文件路径" },
              content: { type: "string", description: "文件内容" }
            },
            required: ["path", "content"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "listFiles",
          description: "列出指定目录下的文件和子目录",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "目录路径，默认当前目录", default: "." }
            },
            required: []
          }
        }
      },
      {
        type: "function",
        function: {
          name: "deletePath",
          description: "删除文件或目录",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "文件或目录路径" },
              recursive: { type: "boolean", description: "是否递归删除目录" }
            },
            required: ["path"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "mkdir",
          description: "创建目录（支持多级嵌套）",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "目录路径" }
            },
            required: ["path"]
          }
        }
      },
    ]
    // 合并插件注册的工具（插件通过 api.tools.register 注册，含执行函数时由插件执行）
    return builtin.concat(getPluginTools())
  }

  function getPluginTools() {
    return (window.Plugins && Plugins.tools && Plugins.tools.list) ? Plugins.tools.list() : []
  }

  /* 工作模式 AI 工具定义（工作模式下可被模型调用） */
  async function runWorkbenchTool(toolCall) {
    var name = toolCall.name
    var args = {}
    try { args = JSON.parse(toolCall.arguments || '{}') } catch (e) { args = {} }

    var result
    try {
      if (window.Plugins && Plugins.tools && Plugins.tools.hasHandler && Plugins.tools.hasHandler(name)) {
        result = await Plugins.tools.call(name, args, toolCall)
      } else if (!window.Workspace) {
        result = '工作模式未加载，无法调用工具'
      } else if (name === 'readFile') {
        result = await window.Workspace.readFile(args.path)
      } else if (name === 'writeFile') {
        result = await window.Workspace.writeFile(args.path, args.content)
      } else if (name === 'listFiles') {
        result = await window.Workspace.listFiles(args.path)
      } else if (name === 'deletePath') {
        result = await window.Workspace.deletePath(args.path, args.recursive)
      } else if (name === 'mkdir') {
        result = await window.Workspace.mkdir(args.path)
      } else {
        result = '未知工具：' + name
      }
    } catch (e) {
      result = '工具执行错误：' + (e && e.message ? e.message : String(e))
    }
    return { name: name, arguments: toolCall.arguments, result: result, id: toolCall.id }
  }

 function svgIcon(name, className) {
   var paths = SVG_ICONS[name]
   if (!paths) return ''
    return '<svg class="' + esc(className || '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + paths + '</svg>'
  }

  function uid() {
    return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  }

  function toast(msg) {
    var t = $('toast')
    if (!t) return
    t.textContent = msg
    t.classList.remove('show')
    // 重新触发进入动画
    void t.offsetWidth
    t.classList.add('show')
    clearTimeout(toast._t)
    toast._t = setTimeout(function () { t.classList.remove('show') }, 3000)
  }

  function saveAll() {
    LS.set('chats', state.chats)
    LS.set('settings', state.settings)
    LS.set('providers', state.providers)
    LS.set('activeModel', state.active)
    LS.set('activeChatId', state.activeId)
  }

  /** 系统是否深色（matchMedia 不可用时退回深色） */
  function isSystemDark() {
    try {
      return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
    } catch (e) {
      return true
    }
  }

  function applyTheme(theme) {
    theme = theme || state.settings.theme || 'system'
    state.settings.theme = theme
    if (theme === 'light' || theme === 'dark') {
      document.documentElement.setAttribute('data-theme', theme)
    } else {
      document.documentElement.removeAttribute('data-theme')
    }
    document.querySelectorAll('.theme-option').forEach(function (b) {
      var on = b.getAttribute('data-theme') === theme
      b.classList.toggle('on', on)
      b.setAttribute('aria-checked', on ? 'true' : 'false')
    })
    var dark = theme === 'dark' || (theme !== 'light' && isSystemDark())
    var toggle = $('theme-toggle')
    if (toggle) {
      toggle.classList.toggle('is-dark', dark)
      toggle.setAttribute('aria-label', dark ? '切换到浅色主题' : '切换到深色主题')
      toggle.title = dark ? '当前深色主题，点击切换浅色' : '当前浅色主题，点击切换深色'
    }
  }

  /* ---------------- 会话管理 ---------------- */

  function activeChat() {
    return state.chats.filter(function (c) { return c.id === state.activeId })[0] || null
  }

  function newChat(switchTo) {
    if (currentMode() === 'workbench') { state.settings.mode = 'chat'; applyMode(true) }
    var c = { id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: '新对话', messages: [], at: Date.now() }
    state.chats.unshift(c)
    state.activeId = c.id
    saveAll()
    renderSidebar()
    renderMessages()
    updateChatTitle()
    focusInputIfDesktop()  // 触屏上禁止自动聚焦，否则会自动弹出软键盘
    return c
  }

  function deleteChat(id) {
    state.chats = state.chats.filter(function (c) { return c.id !== id })
    if (state.activeId === id) state.activeId = state.chats[0] ? state.chats[0].id : null
    if (!state.chats.length) newChat(true)
    saveAll()
    renderSidebar()
    renderMessages()
  }

  /* ---------------- 侧边栏 ---------------- */

  function renderSidebar() {
    var list = $('chat-list')
    var query = ($('chat-search') && $('chat-search').value || '').trim().toLowerCase()
    var chats = state.chats.filter(function (c) {
      return !query || (c.title || '').toLowerCase().indexOf(query) >= 0
    })
    // 置顶排前
    chats = chats.filter(function (c) { return c.pinned }).concat(
      chats.filter(function (c) { return !c.pinned }))
    if (!chats.length) {
      list.innerHTML = '<div class="chat-empty">' + (query ? '没有匹配的聊天' : '暂无对话') + '</div>'
      return
    }
    var html = ''
    if (!query) html += '<div class="chat-group">最近</div>'
    chats.forEach(function (c) {
      html +=
        '<div class="chat-item' + (c.id === state.activeId ? ' active' : '') + '" data-id="' + c.id + '">' +
        (c.pinned ? '<span class="pin" title="已置顶">' + svgIcon('pin', 'pin-icon') + '</span>' : '') +
        '<span class="t">' + esc(c.title) + '</span>' +
        '<button class="more" data-more="' + c.id + '" title="更多操作" aria-label="更多操作">⋯</button>' +
        '</div>'
    })
    list.innerHTML = html
    list.querySelectorAll('.chat-item').forEach(function (n) {
      n.onclick = function (e) {
        if (e.target.closest('[data-more]')) return
        state.activeId = n.getAttribute('data-id')
        var wasWorkbench = currentMode() === 'workbench'
        if (wasWorkbench) state.settings.mode = 'chat'
        saveAll()
        renderSidebar()
        renderMessages()
        updateChatTitle()
        applyMode(wasWorkbench)
        closeSidebarMobile()
      }
    })
    list.querySelectorAll('[data-more]').forEach(function (b) {
      b.onclick = function (e) {
        e.stopPropagation()
        openChatMenu(b, b.getAttribute('data-more'))
      }
    })
    updateChatTitle()
  }

  /* 会话「⋯」菜单：置顶 / 重命名 / 删除 */
  function openChatMenu(anchor, id) {
    var c = state.chats.filter(function (x) { return x.id === id })[0]
    if (!c) return
    showCtxMenu(anchor, [
      { icon: c.pinned ? null : 'pin', label: c.pinned ? '取消置顶' : '置顶', fn: function () {
          c.pinned = !c.pinned
          // 置顶的排到分组头部
          state.chats = state.chats.filter(function (x) { return x.id !== id })
            .sort(function (a, b) { return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.at - a.at })
          state.chats.splice(c.pinned ? 0 : countPinned(), 0, c)
          saveAll(); renderSidebar()
        } },
      { icon: 'edit', label: '重命名', fn: function () {
          promptRename('重命名对话', c.title, function (v) {
            c.title = v; c.at = Date.now(); saveAll(); renderSidebar(); renderMessages()
          })
        } },
      { icon: 'trash', label: '删除', danger: true, fn: function () {
          ;(async () => { if (await confirmDialog('删除这个对话？')) deleteChat(id) })()
        } }
    ])
  }
  function countPinned() {
    return state.chats.filter(function (c) { return c.pinned }).length
  }

  /* 顶栏当前对话标题 */
  function updateChatTitle() {
    var el = $('chat-title')
    if (!el) return
    if (currentMode() === 'workbench') {
      el.textContent = '工作模式'
      return
    }
    var c = activeChat()
    el.textContent = c ? (c.title || '新对话') : 'Meilin'
  }

  /* ---------------- 模式：聊天 / 工作模式 ---------------- */
  function currentMode() {
    return state.settings.mode === 'workbench' ? 'workbench' : 'chat'
  }

  function updateModeChip() {
    var mode = currentMode()
    var label = $('mode-chip-label')
    if (label) label.textContent = mode === 'workbench' ? '工作模式' : '聊天'
    var ico = $('mode-chip-ico')
    if (ico) ico.innerHTML = svgIcon(mode === 'workbench' ? 'terminal' : 'chat', 'mode-ico-svg')
    var btn = $('mode-chip')
    if (btn) btn.setAttribute('aria-expanded', 'false')
  }

  /* 终端面板与右上角圆形按钮：复用 slideOpen/slideClose 与 springAnimate 弹簧动画 */
  var terminalOrbAnim = null
  var terminalPanelOpen = false  // 终端面板是否打开（独立于模式）

  function applyTerminalPanel(show, animate) {
    var panel = $('terminal-panel')
    if (!panel) return
    terminalPanelOpen = show
    if (show) {
      // 面板可见后让 xterm 重算行列（动画期间再补一次）
      if (window.Workspace && window.Workspace.fit) {
        requestAnimationFrame(function () { window.Workspace.fit() })
        setTimeout(function () { window.Workspace.fit() }, 420)
      }
      if (animate) { slideOpen(panel); return }
      slideTokens.set(panel, (slideTokens.get(panel) || 0) + 1)
      cancelSlideAnimations(panel)
      panel.hidden = false
      panel.classList.remove('is-closing')
      var body = panel.querySelector('.modal-body')
      if (body) body.style.transform = ''
      // 面板可见后让 xterm 重算行列（动画期间再补一次）
      if (window.Workspace && window.Workspace.fit) {
        requestAnimationFrame(function () { window.Workspace.fit() })
        setTimeout(function () { window.Workspace.fit() }, 420)
      }
    } else {
      if (animate) { slideClose(panel); return }
      slideTokens.set(panel, (slideTokens.get(panel) || 0) + 1)
      cancelSlideAnimations(panel)
      panel.hidden = true
      panel.classList.remove('is-closing')
    }
  }

  function applyTerminalOrb(show, animate) {
    var btn = $('terminal-btn')
    if (!btn) return
    var ico = $('terminal-btn-ico')
    // show=工作模式（按钮可见）；图标根据面板是否打开区分
    var panelOpen = terminalPanelOpen
    if (ico) ico.innerHTML = svgIcon(panelOpen ? 'chat' : 'terminal', 'terminal-orb-svg')
    btn.setAttribute('aria-label', panelOpen ? '返回聊天' : '打开终端')
    btn.title = panelOpen ? '返回聊天' : '终端'
    if (terminalOrbAnim) {
      try { terminalOrbAnim.cancel() } catch (e) {}
      terminalOrbAnim = null
    }
    if (!animate) {
      btn.style.transform = ''
      btn.classList.toggle('show', show)
      return
    }
    if (show) {
      btn.style.transform = ''
      btn.classList.add('show')
      var animIn = springAnimate(btn, 1.2, 0, 230, 18)
      terminalOrbAnim = animIn
      Promise.resolve(animIn && animIn.finished).catch(function () {}).then(function () {
        if (terminalOrbAnim === animIn) {
          try { animIn.cancel && animIn.cancel() } catch (e) {}
          terminalOrbAnim = null
        }
      })
    } else {
      var animOut = springAnimate(btn, 0, 1.2, 260, 22)
      terminalOrbAnim = animOut
      btn.classList.remove('show')
      Promise.resolve(animOut && animOut.finished).catch(function () {}).then(function () {
        if (terminalOrbAnim === animOut) {
          try { animOut.cancel && animOut.cancel() } catch (e) {}
          terminalOrbAnim = null
        }
      })
    }
  }

  /** 应用当前模式：聊天模式保持原样；工作模式保留聊天界面，AI 可调用工具，
   *  终端面板不自动打开，由右上角按钮手动开关（避免遮挡聊天输入框） */
  function applyMode(animate) {
    var mode = currentMode()
    var isWorkbench = mode === 'workbench'
    document.body.classList.toggle('mode-workbench', isWorkbench)
    // 工作模式下不自动打开终端面板，保持聊天界面完整可用
    applyTerminalOrb(isWorkbench, !!animate)
    updateModeChip()
    updateChatTitle()
    if (isWorkbench && window.Workspace) {
      try {
        var wp = window.Workspace.open()
        if (wp && wp.catch) wp.catch(function () {})
      } catch (e) {}
    }
    autoGrow()
  }

  function setMode(mode) {
    mode = mode === 'workbench' ? 'workbench' : 'chat'
    if (currentMode() === mode && state.settings.mode === mode) {
      applyMode(false)
      return
    }
    state.settings.mode = mode
    saveAll()
    applyMode(true)
    if (mode === 'chat') {
      renderMessages()
      scrollToBottom()
      focusInputIfDesktop()
    } else {
      // 工作模式：保持聊天界面，不自动打开终端面板，用户可随时通过右上角按钮手动打开
      focusInputIfDesktop()
    }
  }

  async function runWorkbenchCommand(raw) {
    var text = String(raw == null ? '' : raw).trim()
    if (!text) return
    var ti = $('terminal-input')
    if (ti) {
      ti.value = ''
      try { ti.focus() } catch (e) {}
    }
    if (!window.Workspace) { toast('工作模式未加载'); return }
    try { await window.Workspace.exec(text) } catch (e) { toast('工作模式出错：' + (e && e.message || e)) }
    if (ti && currentMode() === 'workbench') ti.focus()
  }

  /* 通用上下文菜单 */
  function showCtxMenu(anchor, items) {
    var menu = $('ctx-menu')
    menu.innerHTML = items.map(function (it, i) {
      return '<button role="menuitem" data-i="' + i + '"' + (it.danger ? ' class="danger"' : '') + '>' +
        (it.icon ? svgIcon(it.icon, 'ctx-menu-icon') : '') + '<span>' + esc(it.label) + '</span></button>'
    }).join('')
    menu.hidden = false
    var r = anchor.getBoundingClientRect()
    var mw = menu.offsetWidth, mh = menu.offsetHeight
    var left = Math.min(r.left, window.innerWidth - mw - 8)
    var top = r.bottom + 6
    if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6)
    menu.style.left = Math.max(8, left) + 'px'
    menu.style.top = top + 'px'
    menu.querySelectorAll('button').forEach(function (b) {
      b.onclick = function () {
        hideCtxMenu()
        items[+b.getAttribute('data-i')].fn()
      }
    })
    setTimeout(function () {
      document.addEventListener('pointerdown', hideCtxMenuOutside, { once: true })
    }, 0)
  }
  function hideCtxMenuOutside(e) {
    var menu = $('ctx-menu')
    if (menu.contains(e.target)) {
      document.addEventListener('pointerdown', hideCtxMenuOutside, { once: true })
      return
    }
    hideCtxMenu()
  }
  function hideCtxMenu() {
    $('ctx-menu').hidden = true
  }

  var slideTokens = new WeakMap()
  function springFrames(from, to, stiffness, damping) {
    var dt = 1 / 120
    var position = 0
    var velocity = 0
    var elapsed = 0
    var samples = []
    samples.push({ transform: 'translate3d(' + (from * 100) + '%, 0, 0)', time: 0 })
    while (elapsed < 1.1) {
      var acceleration = stiffness * (1 - position) - damping * velocity
      velocity += acceleration * dt
      position += velocity * dt
      elapsed += dt
      if (Math.round(elapsed / dt) % 2 === 0) {
        var value = from + (to - from) * position
        samples.push({ transform: 'translate3d(' + (value * 100) + '%, 0, 0)', time: elapsed })
      }
      if (elapsed > 0.35 && Math.abs(1 - position) < 0.001 && Math.abs(velocity) < 0.02) break
    }
    var frames = samples.map(function (sample) {
      return { transform: sample.transform, offset: sample.time / elapsed }
    })
    frames.push({ transform: 'translate3d(' + (to * 100) + '%, 0, 0)', offset: 1 })
    return { keyframes: frames, duration: elapsed * 1000 }
  }

  function springAnimate(element, from, to, stiffness, damping) {
    var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    var spring = reduced
      ? { keyframes: [
          { transform: 'translate3d(' + (from * 100) + '%, 0, 0)', offset: 0 },
          { transform: 'translate3d(' + (to * 100) + '%, 0, 0)', offset: 1 }
        ], duration: 1 }
      : springFrames(from, to, stiffness, damping)
    return animateElement(element, spring.keyframes, {
      duration: spring.duration,
      easing: 'linear',
      fill: 'both'
    })
  }

  function animateElement(element, frames, options) {
    if (typeof element.animate === 'function') return element.animate(frames, options)
    var finalFrame = frames[frames.length - 1]
    Object.keys(finalFrame).forEach(function (key) {
      if (key !== 'offset') element.style[key] = finalFrame[key]
    })
    return { finished: Promise.resolve(), cancel: function () {} }
  }

  function cancelSlideAnimations(modal) {
    if (modal.__slideAnimations) {
      modal.__slideAnimations.forEach(function (animation) { animation.cancel() })
    }
    modal.__slideAnimations = []
  }

  function slideOpen(id) {
    var modal = typeof id === 'string' ? $(id) : id
    if (!modal) return
    var token = (slideTokens.get(modal) || 0) + 1
    slideTokens.set(modal, token)
    cancelSlideAnimations(modal)
    modal.hidden = false
    modal.classList.remove('is-closing')
    var body = modal.querySelector('.modal-body')
    var mask = modal.querySelector('.modal-mask')
    if (!body || !mask) return
    var bodyAnimation = springAnimate(body, -1, 0, 230, 18)
    var maskAnimation = animateElement(mask, [{ opacity: 0 }, { opacity: 1 }], {
      duration: window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : 220,
      easing: 'ease-out',
      fill: 'both'
    })
    modal.__slideAnimations = [bodyAnimation, maskAnimation]
    Promise.all(modal.__slideAnimations.map(function (animation) { return animation.finished.catch(function () {}) }))
      .then(function () {
        if (slideTokens.get(modal) === token) cancelSlideAnimations(modal)
      })
  }

  function slideClose(id) {
    var modal = typeof id === 'string' ? $(id) : id
    if (!modal || modal.hidden || modal.classList.contains('is-closing')) return Promise.resolve(false)
    var token = (slideTokens.get(modal) || 0) + 1
    slideTokens.set(modal, token)
    cancelSlideAnimations(modal)
    modal.classList.add('is-closing')
    var body = modal.querySelector('.modal-body')
    var mask = modal.querySelector('.modal-mask')
    if (!body || !mask) { modal.hidden = true; return Promise.resolve(true) }
    var bodyAnimation = springAnimate(body, 0, -1, 260, 22)
    var maskAnimation = animateElement(mask, [{ opacity: 1 }, { opacity: 0 }], {
      duration: window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : 170,
      easing: 'ease-in',
      fill: 'both'
    })
    modal.__slideAnimations = [bodyAnimation, maskAnimation]
    return Promise.all(modal.__slideAnimations.map(function (animation) { return animation.finished.catch(function () {}) }))
      .then(function () {
        if (slideTokens.get(modal) !== token) return false
        cancelSlideAnimations(modal)
        modal.hidden = true
        modal.classList.remove('is-closing')
        return true
      })
  }

  /* 通用重命名弹窗 */
  function promptRename(title, current, cb) {
    var modal = $('rename-modal')
    var input = $('rename-input')
    modal.hidden = false
    input.value = current || ''
    setTimeout(function () { input.focus(); input.select() }, 30)
    function done() {
      var v = input.value.trim()
      close()
      if (v && v !== current) cb(v)
    }
    function close() {
      modal.hidden = true
      $('rename-ok').onclick = null
      $('rename-cancel').onclick = null
      $('rename-close').onclick = null
      input.onkeydown = null
    }
    $('rename-ok').onclick = done
    $('rename-cancel').onclick = close
    $('rename-close').onclick = close
    modal.querySelector('.modal-mask').onclick = close
    input.onkeydown = function (e) { if (e.key === 'Enter') done() }
  }

    function closeSidebarMobile() {
    if (window.innerWidth <= 820) {
      $('sidebar').classList.remove('open')
      $('sidebar-backdrop').setAttribute('aria-hidden', 'true')
    }
  }

  /* 自定义确认弹窗（替代原生 confirm，风格与页面一致） */
  function confirmDialog(message) {
    return new Promise((resolve) => {
      const modal = $('confirm-modal')
      const msgEl = $('confirm-message')
      const okBtn = $('confirm-ok')
      const cancelBtn = $('confirm-cancel')
      const closeBtn = $('confirm-close')
      const mask = modal.querySelector('.modal-mask')

      msgEl.textContent = message
      modal.hidden = false

      function cleanup() {
        modal.hidden = true
        okBtn.removeEventListener('click', onOk)
        cancelBtn.removeEventListener('click', onCancel)
        closeBtn.removeEventListener('click', onCancel)
        mask.removeEventListener('click', onCancel)
      }

      function onOk() { cleanup(); resolve(true) }
      function onCancel() { cleanup(); resolve(false) }

      okBtn.addEventListener('click', onOk)
      cancelBtn.addEventListener('click', onCancel)
      closeBtn.addEventListener('click', onCancel)
      mask.addEventListener('click', onCancel)
    })
  }

  /** 显示消息详细信息弹窗 */
  function showMessageInfo(text) {
    var modal = $('info-modal')
    var contentEl = $('info-content')
    contentEl.textContent = text
    modal.hidden = false
  }

  function closeMessageInfo() {
    $('info-modal').hidden = true
  }

  function openSidebarMobile() {
    $('sidebar').classList.add('open')
    $('sidebar-backdrop').setAttribute('aria-hidden', 'false')
  }

  /* ---------------- 消息渲染 ---------------- */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }

  /** 思考链归一化：把所有来源的思考标记统一成 <thinking>…</thinking>
   *  覆盖：全角＜think＞、@@Thinking Process、OpenAI channel 协议、
   *  <|analysis|>、think 短标签 / <thinking>（含流式未闭合）。
   *  流式未闭合时只输出未闭合的 <thinking>…，不补闭合标签，
   *  否则 isThinking / splitThinking.open 判断不出「思考中」。
   *  正则顺序：先全角→半角，再 @@/channel/analysis，最后 think 标签统一。 */
  function normalizeThinking(t) {
    t = String(t == null ? '' : t)
    // 0) 全角标签 → 半角（只处理 think 标签，避免改动正文里的全角括号）
    t = t.replace(/＜(\/?(?:think(?:ing)?))＞/gi, '<$1>')
    // 1) 行首 @@Thinking Process: → <thinking>（结束交给后续规则）
    t = t.replace(/^(\s*)@@\s*Thinking\s*Process\s*:?\s*/i, '$1<thinking>')
    // 2) OpenAI channel 协议 <|channel|>analysis<|message|>…<|end|>/<|return|>
    t = t.replace(/<\|channel\|>\s*analysis\s*<\|message\|>([\s\S]*?)(<\|(?:end|return)\|>|$)/gi,
      function (_, b, end) {
        var x = b.trim()
        return x ? '<thinking>' + x + (end ? '</thinking>' : '') : ''
      })
    // 3) <|analysis|>… 任意结束标记（流式未闭合匹配到结尾，不补闭合标签）
    t = t.replace(/<\|analysis\|>([\s\S]*?)(<\/think(?:ing)?>|<\|im_end\|>|<\|eot_id\|>|<\|end\|>|$)/gi,
      function (_, b, end) {
        var x = b.trim()
        return x ? '<thinking>' + x + (end ? '</thinking>' : '') : ''
      })
    // 4) think 短标签 / <thinking> 统一（含未闭合）
    t = t.replace(/<think(?:ing)?>([\s\S]*?)(<\/think(?:ing)?>|$)/gi,
      function (_, b, end) {
        var x = b.trim()
        return x ? '<thinking>' + x + (end ? '</thinking>' : '') : ''
      })
    return t
  }

  /** 清洗消息内容：统一思考标记 + 清掉其余控制标记 */
  function sanitizeContent(text) {
    var t = normalizeThinking(String(text == null ? '' : text))
    // 移除 <ds_safety>...</ds_safety> 标签及其中内容
    t = t.replace(/<ds_safety>[\s\S]*?<\/ds_safety>/g, '')
    t = t.replace(/^\s*(Safe|Unsafe|安全|不安全)\b\s*/i, '')
    t = t.replace(/\n\s*(Safe|Unsafe|安全|不安全)\b\s*/gi, '\n')

    // 移除残留的控制标记（<thinking> 已由归一化生成，这里只清 <|…|> 之类）
    t = t.replace(/<\|[^|]*\|>/g, '')
    t = t.replace(/<\/?assistant\d*>/gi, '')
    t = t.replace(/<\/?(system|user)>/gi, '')
    // 移除行首残留的 @@ 控制标记
    t = t.replace(/^@@\s*/gm, '')
    // 移除行首残留控制词
    t = t.replace(/^(?:final|visible|analysis|commentary|internal|reasoning)\s*/i, '')
    // 清理多余空行
    t = t.replace(/\n{3,}/g, '\n\n').trim()
    return t
  }

  function md(text) {
    try { return window.MD.render(sanitizeContent(text)) } catch (e) { return '<pre>' + esc(text) + '</pre>' }
  }

  /** 把清洗后的文本切成片段序列，支持一段正文里出现多段 <thinking>
   *  片段：{ kind:'think'|'text', text, open:未闭合=流式思考中 }
   */
  function splitThinking(clean) {
    var segs = []
    var re = /<thinking>([\s\S]*?)(<\/thinking>|$)/g
    var last = 0
    var m
    while ((m = re.exec(clean)) !== null) {
      var pre = clean.slice(last, m.index)
      if (pre.trim()) segs.push({ kind: 'text', text: pre })
      segs.push({ kind: 'think', text: m[1].trim(), open: m[0].indexOf('</thinking>') < 0 })
      last = m.index + m[0].length
    }
    var tail = clean.slice(last)
    if (tail.trim()) segs.push({ kind: 'text', text: tail })
    return segs
  }

  /** 去掉思考段，只留下要给模型看/复制给用户的正文 */
  function visibleText(clean) {
    return splitThinking(clean)
      .filter(function (s) { return s.kind === 'text' })
      .map(function (s) { return s.text })
      .join('')
      .trim()
  }

  /** 流式思考中：只渲染尾部 N 行，避免每来一个 delta 都渲染全文（手机上不卡） */
  function renderLiveThinking(text) {
    var lines = text.split('\n')
    var last = lines.slice(-4)
    if (last.length && last[0].length > 60) {
      // 第一行只保留下半截，做出「正在生长」的读感
      last[0] = last[0].slice(Math.ceil(last[0].length / 2))
    }
    return MD.render(last.join('\n'))
  }

  /* 思考链展开状态：按「消息序号:思考段序号」保存。
   *  流式每来一个 delta 都会重渲染消息内容，靠这张表把展开状态带过去，
   *  否则用户刚展开就被下一次重渲染拍回折叠。 */
  var thinkingOpen = {}

  /* 记下某个思考块的展开状态（key = 会话id:消息序号:思考段序号）。
   *  状态表只作「最近 N 条」缓存：超出上限整体清空重来，
   *  内存无上限增长，手机上长时间挂着不担心越攒越多。 */
  function setThinkingOpen(key, open) {
    if (Object.keys(thinkingOpen).length > 400 && !(key in thinkingOpen)) thinkingOpen = {}
    thinkingOpen[key] = open
  }

  /** 思考块正文：展开显示全文，折叠时流式只显示尾部摘要 */
  function renderThinkingBody(text, live, expanded) {
    if (expanded) {
      // 展开：完整原文。流式中用纯文本，避免每个 delta 都重跑 Markdown
      return live ? '<pre class="thinking-plain">' + esc(text) + '</pre>' : MD.render(text)
    }
    return live ? renderLiveThinking(text) : ''
  }

  function renderThinkingBlock(text, live, key) {
    var label = live ? '思考中' : '思考过程'
    var expanded = !!thinkingOpen[key]
    var body = renderThinkingBody(text, live, expanded)
    return (
      '<div class="thinking-block ' + (live ? 'thinking-status' : 'thinking-complete') + '" data-th-key="' + esc(key) + '">' +
      '<div class="thinking-header" data-th="1" role="button" tabindex="0" aria-expanded="' + (expanded ? 'true' : 'false') + '">' +
      '<span class="thinking-label">' + label + '</span>' +
      '<button class="thinking-toggle-btn" type="button" data-th="1" aria-label="切换思考链展开/折叠">' + (expanded ? '折叠' : '展开') + '</button>' +
      '</div>' +
      // 原文存 data-text，展开时再渲染全文，避免每次重渲染都做一遍 Markdown
      '<div class="thinking-content' + (live ? ' live' : '') + (expanded ? ' expanded' : '') + '" data-th="1"' +
      ' data-text="' + esc(text) + '" data-expanded="' + (expanded ? 'true' : 'false') + '">' + body + '</div>' +
      '</div>'
    )
  }

  function formatToolArguments(value) {
    if (typeof value !== 'string') {
      try { return JSON.stringify(value, null, 2) || String(value || '') } catch (e) { return String(value) }
    }
    try { return JSON.stringify(JSON.parse(value), null, 2) } catch (e) { return value }
  }

  /** 解析 web_search 结果条目数组；兼容：字符串/对象、直接数组或包一层 {result:[...]} */
  function parseSearchItems(value) {
    var obj = value
    if (typeof value === 'string') {
      try { obj = JSON.parse(value) } catch (e) { return null }
    }
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && Array.isArray(obj.result)) obj = obj.result
    if (!Array.isArray(obj)) return null
    var items = obj.filter(function (it) {
      return it && typeof it === 'object' && typeof it.url === 'string' && it.url
    })
    return items.length ? items : null
  }

  /** web_search 来源弹窗：点击卡片弹出 AI 获取到的内容，弹窗内「前往」按钮再跳转原文 */
  var wsModalEl = null
  function ensureWsModal() {
    if (wsModalEl) return wsModalEl
    wsModalEl = document.createElement('div')
    wsModalEl.className = 'ws-modal'
    wsModalEl.hidden = true
    wsModalEl.innerHTML =
      '<div class="ws-modal-mask"></div>' +
      '<div class="ws-modal-card" role="dialog" aria-modal="true">' +
      '<div class="ws-modal-head"><span class="ws-source-domain ws-modal-domain"></span>' +
      '<button type="button" class="ws-modal-close">关闭</button></div>' +
      '<div class="ws-modal-title"></div>' +
      '<div class="ws-modal-snippet"></div>' +
      '<div class="ws-modal-url"></div>' +
      '<div class="ws-modal-actions"><a class="ws-modal-go" target="_blank" rel="noopener noreferrer">前往原文 ↗</a></div>' +
      '</div>'
    document.body.appendChild(wsModalEl)
    wsModalEl.addEventListener('click', function (e) {
      if (e.target.classList && e.target.classList.contains('ws-modal-mask')) closeWsModal()
      if (e.target.closest && e.target.closest('.ws-modal-close')) closeWsModal()
    })
    return wsModalEl
  }
  function openWsModal(item) {
    ensureWsModal()
    wsModalEl.querySelector('.ws-modal-domain').textContent = item.domain + (item.engine ? ' · ' + item.engine : '')
    wsModalEl.querySelector('.ws-modal-title').textContent = item.title
    wsModalEl.querySelector('.ws-modal-snippet').textContent = item.snippet || '（AI 检索时该来源未返回摘要内容）'
    wsModalEl.querySelector('.ws-modal-url').textContent = item.url
    wsModalEl.querySelector('.ws-modal-go').setAttribute('href', item.url)
    wsModalEl.hidden = false
  }
  function closeWsModal() {
    if (wsModalEl) wsModalEl.hidden = true
  }
  // 事件委托立即绑定：点击任意来源卡片打开弹窗（卡片不再直接跳转）
  document.addEventListener('click', function (e) {
    var card = e.target.closest && e.target.closest('.ws-source')
    if (!card) return
    var url = card.getAttribute('data-ws-url')
    if (!url) return
    e.preventDefault()
    openWsModal({
      url: url,
      title: card.getAttribute('data-ws-title') || url,
      domain: card.getAttribute('data-ws-domain') || '',
      engine: card.getAttribute('data-ws-engine') || '',
      snippet: card.getAttribute('data-ws-snippet') || ''
    })
  })
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeWsModal()
  })

  /** web_search 结果渲染成来源卡片（点击弹窗查看内容）；解析失败返回 null（由调用方退回原始 JSON） */
  function renderWebSearchResult(value) {
    var items = parseSearchItems(value)
    if (!items) return null
    var out = '<div class="ws-sources"><div class="ws-sources-title">来源 · ' + items.length + ' 条（点击查看 AI 获取的内容）</div>'
    items.forEach(function (it) {
      var host = it.source || ''
      if (!host) { try { host = new URL(it.url).host } catch (e) {} }
      out += '<button type="button" class="ws-source"' +
        ' data-ws-url="' + esc(it.url) + '"' +
        ' data-ws-title="' + esc(it.title || it.url) + '"' +
        ' data-ws-domain="' + esc(host) + '"' +
        ' data-ws-engine="' + esc(it.engine || '') + '"' +
        ' data-ws-snippet="' + esc(it.snippet || '') + '">' +
        '<span class="ws-source-domain">' + esc(host) + (it.engine ? ' · ' + esc(it.engine) : '') + '</span>' +
        '<span class="ws-source-title">' + esc(it.title || it.url) + '</span>' +
        (it.snippet ? '<span class="ws-source-snippet">' + esc(it.snippet) + '</span>' : '') +
        '</button>'
    })
    out += '</div>'
    return '<div class="tool-call-result-label">执行结果</div>' + out
  }

  /** 正文渲染：若整段是模型回显的 web_search 结果 JSON，渲染成来源列表而不是原始 JSON */
  function renderAssistantText(text) {
    var t = String(text || '').trim()
    if (t.charAt(0) === '{' && t.indexOf('"web_search"') !== -1) {
      try {
        if (JSON.parse(t)) {
          var html = renderWebSearchResult(t)
          if (html) return html
        }
      } catch (e) { /* 非合法 JSON，按正常正文渲染 */ }
    }
    return MD.render(text)
  }

  function renderToolCalls(toolCalls) {
    if (!toolCalls || !toolCalls.length) return ''
    var pending = toolCalls.filter(function (tool) { return tool.status !== 'completed' }).length
    var summary = pending ? '工具调用进行中 · ' + pending + ' 项' : '工具调用完成 · ' + toolCalls.length + ' 项'
    return '<div class="tool-call-group">' +
      '<div class="tool-call-group-title"><span class="tool-call-indicator' + (pending ? ' is-running' : '') + '"></span>' +
      esc(summary) + '</div>' +
      toolCalls.map(function (tool, index) {
        var title = tool.name || '等待工具名称…'
        var status = tool.status === 'completed'
          ? (tool.error ? '执行失败' : '执行完成')
          : tool.status === 'executing' ? '正在执行'
            : tool.status === 'requested' ? '等待执行' : '正在生成调用'
        var args = formatToolArguments(tool.arguments || '')
        var resultHtml = tool.result === undefined ? '' :
          (renderWebSearchResult(tool.result) ||
            '<div class="tool-call-result-label">执行结果</div><pre class="tool-call-result"><code>' + esc(formatToolArguments(tool.result)) + '</code></pre>')
        var stateClass = tool.status === 'completed' ? ' tool-call-completed'
          : tool.status === 'requested' ? ' tool-call-requested'
            : tool.status === 'executing' ? ' tool-call-executing' : ' tool-call-running'
        return '<section class="thinking-block tool-call-block' + stateClass + '" data-tool-index="' + index + '">' +
          '<div class="thinking-header tool-call-header" role="button" tabindex="0" aria-expanded="' + (tool.expanded ? 'true' : 'false') + '">' +
          '<span class="tool-call-status">' + esc(status) + '</span>' +
          '<span class="tool-call-name">' + esc(title) + '</span>' +
          '<span class="tool-call-chevron" aria-hidden="true"></span>' +
          '</div>' +
          '<div class="thinking-content tool-call-content' + (tool.expanded ? ' expanded' : '') + '"' +
          (tool.expanded ? '' : ' hidden') + '>' +
          '<div class="tool-call-meta">' + (tool.id ? '<span>调用 ID：' + esc(tool.id) + '</span>' : '') +
          '<span>' + esc(status) + '</span></div>' +
          '<div class="tool-call-result-label">参数</div><pre><code>' + esc(args || '等待参数…') + '</code></pre>' + resultHtml +
          '</div></section>'
      }).join('') + '</div>'
  }

  function bindToolCallToggles(root, msg) {
    if (!root || !msg) return
    root.querySelectorAll('.tool-call-block').forEach(function (block) {
      var index = parseInt(block.getAttribute('data-tool-index'), 10)
      var roundAttr = block.getAttribute('data-tool-round')
      var round = (roundAttr === null || roundAttr === '') ? null : parseInt(roundAttr, 10)
      var tool = msg.toolCalls && msg.toolCalls[index]
      if (round !== null) {
        var byRound = (msg.toolCalls || []).filter(function (t) { return t.round === round && t.index === index })[0]
        if (byRound) tool = byRound
      }
      var header = block.querySelector('.tool-call-header')
      if (!tool || !header) return
      function toggle() {
        tool.expanded = !tool.expanded
        header.setAttribute('aria-expanded', tool.expanded ? 'true' : 'false')
        var details = block.querySelector('.tool-call-content')
        details.hidden = !tool.expanded
        details.classList.toggle('expanded', tool.expanded)
      }
      header.onclick = toggle
      header.onkeydown = function (event) {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          toggle()
        }
      }
    })
  }

  /** 基于事件日志按时序渲染：thinking → tool_call → thinking → tool_call ...
   *  连续的 thinking 片段（流式 delta 或旧版本逐块记录）合并成一个思考块，
   *  正文 text 事件用 Markdown 渲染；旧消息没有 text 事件时从 msg.content 兜底提取正文。 */
  function renderEventLog(eventLog, msg, keyBase, isThinking) {
    if (!eventLog || !eventLog.length) {
      // 回退：无事件日志时使用旧方式（工具调用组 + 思考链）
      var clean0 = sanitizeContent(msg.content)
      return renderToolCalls(msg.toolCalls) + renderMessageContent(clean0, isThinking, keyBase)
    }
    var out = ''
    var thinkBuf = null
    var hasTextEvent = false
    function flushThink() {
      if (!thinkBuf) return
      // 只有流式进行中（isThinking）才显示「思考中」；历史消息一律按已完成渲染
      out += renderThinkingBlock(thinkBuf.text, !!thinkBuf.live && !!isThinking, (keyBase || 'm') + ':th:' + thinkBuf.idx)
      thinkBuf = null
    }
    eventLog.forEach(function (e, i) {
      if (e.kind === 'thinking') {
        if (!thinkBuf) {
          thinkBuf = { text: e.text || '', live: !!e.live, idx: e.idx != null ? e.idx : i }
        } else {
          thinkBuf.text += (e.text || '')
          thinkBuf.live = thinkBuf.live || !!e.live
        }
      } else if (e.kind === 'text') {
        hasTextEvent = true
        flushThink()
        out += MD.render(e.text || '')
      } else if (e.kind === 'tool_call') {
        flushThink()
        var tool = null
        var list = msg.toolCalls || []
        if (e.round != null) {
          tool = list.filter(function (t) { return t.round === e.round && t.index === e.index })[0]
        }
        if (!tool) tool = list[e.index]
        if (tool) out += renderToolCallSingle(tool, e.index, keyBase + ':tc:' + e.index)
      }
    })
    flushThink()
    // 旧消息兼容：没有 text 事件时，从原始内容里取非思考段正文补在末尾
    if (!hasTextEvent) {
      var clean = sanitizeContent(msg.content || '')
      splitThinking(clean).forEach(function (s) {
        if (s.kind === 'text') out += renderAssistantText(s.text)
      })
    }
    return out
  }

  /** 渲染单个工具调用（不加 group 包裹） */
  function renderToolCallSingle(tool, index, keyBase) {
    var title = tool.name || '等待工具名称…'
    var status = tool.status === 'completed'
      ? (tool.error ? '执行失败' : '执行完成')
      : tool.status === 'executing' ? '正在执行'
        : tool.status === 'requested' ? '等待执行' : '正在生成调用'
    var args = formatToolArguments(tool.arguments || '')
    var resultHtml = tool.result === undefined ? '' :
      (renderWebSearchResult(tool.result) ||
        '<div class="tool-call-result-label">执行结果</div><pre class="tool-call-result"><code>' + esc(formatToolArguments(tool.result)) + '</code></pre>')
    var stateClass = tool.status === 'completed' ? ' tool-call-completed'
      : tool.status === 'requested' ? ' tool-call-requested'
        : tool.status === 'executing' ? ' tool-call-executing' : ' tool-call-running'
    return '<section class="thinking-block tool-call-block' + stateClass + '" data-tool-index="' + index + '" data-tool-round="' + (tool.round != null ? tool.round : '') + '">' +
      '<div class="thinking-header tool-call-header" role="button" tabindex="0" aria-expanded="' + (tool.expanded ? 'true' : 'false') + '">' +
      '<span class="tool-call-status">' + esc(status) + '</span>' +
      '<span class="tool-call-name">' + esc(title) + '</span>' +
      '<span class="tool-call-chevron" aria-hidden="true"></span>' +
      '</div>' +
      '<div class="thinking-content tool-call-content' + (tool.expanded ? ' expanded' : '') + '"' +
      (tool.expanded ? '' : ' hidden') + '>' +
      '<div class="tool-call-meta">' + (tool.id ? '<span>调用 ID：' + esc(tool.id) + '</span>' : '') +
      '<span>' + esc(status) + '</span></div>' +
      '<div class="tool-call-result-label">参数</div><pre><code>' + esc(args || '等待参数…') + '</code></pre>' + resultHtml +
      '</div></section>'
  }

  /** 渲染单条消息的完整 HTML（原始文本 → 思考链块 + 正文）
   *  clean 是 sanitizeContent 的结果；isThinking 表示是否还在思考中
   */
  function renderMessageContent(clean, isThinking, keyBase) {
    var segs = splitThinking(clean)
    var out = ''
    var lastThink = -1
    segs.forEach(function (s, i) {
      if (s.kind === 'think') lastThink = i
    })
    segs.forEach(function (s, i) {
      if (s.kind === 'text') {
        out += renderAssistantText(s.text)
        return
      }
      // 未闭合，或「还在线且是最后一段」都算思考中
      var live = s.open || (isThinking && i === lastThink)
      out += renderThinkingBlock(s.text, live, (keyBase || 'm') + ':' + i)
    })
    return out
  }

  /** 切换思考链展开/折叠
   *  点击目标可以是 header 或里面的按钮，两者都在 block 上用 data-th 标记；
   *  原文存 data-text，展开时再渲染，折叠时清空，绝不误伤正文。
   */
  window.toggleThinking = function (target) {
    var block = target && target.closest ? target.closest('.thinking-block') : null
    if (!block) return
    var content = block.querySelector('.thinking-content')
    var header = block.querySelector('.thinking-header')
    var btn = block.querySelector('.thinking-toggle-btn')
    if (!content) return
    var key = block.getAttribute('data-th-key') || ''
    var expanded = !thinkingOpen[key]
    setThinkingOpen(key, expanded)
    content.classList.toggle('expanded', expanded)
    content.setAttribute('data-expanded', expanded ? 'true' : 'false')
    if (header) header.setAttribute('aria-expanded', expanded ? 'true' : 'false')
    if (btn) btn.textContent = expanded ? '折叠' : '展开'
    var text = content.getAttribute('data-text') || ''
    var live = content.classList.contains('live')
    if (expanded) {
      content.innerHTML = live ? '<pre class="thinking-plain">' + esc(text) + '</pre>' : MD.render(text)
      renderMath(content)
    } else {
      content.innerHTML = live ? renderLiveThinking(text) : ''
    }
  }

  function renderMessages() {
    var c = activeChat()
    if (!c || !c.messages.length) {
      messagesEl.innerHTML =
        '<div class="empty"><h1>有什么可以帮到你？</h1>' +
        '<div class="suggs">' +
        '<button class="sugg" data-sugg="用通俗易懂的话解释一下什么是 HTTPS"><div class="s-title">解释 HTTPS</div><div class="s-sub">用通俗易懂的话</div></button>' +
        '<button class="sugg" data-sugg="写一段 Python 冒泡排序，带上注释"><div class="s-title">写代码</div><div class="s-sub">Python 冒泡排序</div></button>' +
        '<button class="sugg" data-sugg="帮我润色一封请假邮件，语气委婉"><div class="s-title">写邮件</div><div class="s-sub">润色请假信</div></button>' +
        '<button class="sugg" data-sugg="给我讲个冷笑话"><div class="s-title">聊天</div><div class="s-sub">讲个冷笑话</div></button>' +
        '</div></div>'
      messagesEl.querySelectorAll('[data-sugg]').forEach(function (b) {
        b.onclick = function () {
          inputEl.value = b.getAttribute('data-sugg')
          autoGrow()
          send()
        }
      })
      return
    }
    var html = '<div class="messages-inner">'
    c.messages.forEach(function (m, i) {
      var isAssistant = m.role === 'assistant'
      var clean = sanitizeContent(m.content)
      // 助手消息处理思考链；所有消息的文本都经过安全 Markdown 渲染。
      // 基于事件日志按时序渲染：thinking → tool_call → thinking → tool_call ...
      var contentHtml = m.role === 'user'
        ? MD.render(clean)
        : (m.eventLog && m.eventLog.length
            ? renderEventLog(m.eventLog, m, c.id + ':' + i, false)
            : renderToolCalls(m.toolCalls) + renderMessageContent(clean, false, c.id + ':' + i))
      if (m.error) {
        contentHtml = '<div class="message-error-content"><span class="message-error-icon" title="请求失败">' +
          svgIcon('warning') + '</span><div>' + contentHtml + '</div></div>'
      }
      // 组装消息操作按钮（含信息按钮）
      var actions = '<div class="msg-actions">'
      actions += '<button class="msg-info-btn" data-info="' + i + '" title="消息信息">ⓘ</button>'
      if (isAssistant && !state.streaming && i === c.messages.length - 1) {
        actions += '<button data-regen="1">重新生成</button>'
      }
      actions += '<button data-copymsg="' + i + '">复制</button>'
      if (isAssistant) {
        actions += '<button data-savefile="' + i + '" title="把这条回复存为 Markdown 文件">存文件</button>'
      }
      // 插件注入的消息操作
      if (window.Plugins) {
        Plugins.getMessageActions().forEach(function (a) {
          if (a.role !== m.role) return
          actions += '<button data-plugact="' + esc(a.id) + '">' + esc(a.label) + '</button>'
        })
      }
      actions += '</div>'
      html +=
        '<div class="msg ' + m.role + '">' +
        '<div class="avatar">' + (m.role === 'user' ? '我' : 'AI') + '</div>' +
        '<div class="body"><div class="role">' + (m.role === 'user' ? '我' : 'Meilin') + '</div>' +
        '<div class="content">' + contentHtml + '</div>' +
        actions
      html += '</div></div>'
    })
    html += '</div>'
    messagesEl.innerHTML = html
    bindMessageActions()
    scrollToBottom()
    // 渲染 KaTeX 数学公式
    renderMath(messagesEl)
  }

  function bindMessageActions() {
    // 存整条回复为 Markdown 文件
    messagesEl.querySelectorAll('[data-savefile]').forEach(function (b) {
      b.onclick = function () {
        var idx = +b.getAttribute('data-savefile')
        var m = activeChat() && activeChat().messages[idx]
        if (!m) return
        var c = activeChat()
        var f = window.Library && Library.add({
          content: sanitizeContent(m.content), kind: 'markdown',
          lang: 'markdown', chatTitle: (c && c.title) || 'chat'
        })
        toast(f ? '已存入资料库：' + f.name : '存入失败（内容为空或过大）')
        updateEntryCounts()
      }
    })
    // 插件注入的消息操作
    messagesEl.querySelectorAll('[data-plugact]').forEach(function (b) {
      b.onclick = function () {
        var id = b.getAttribute('data-plugact')
        var act = Plugins.getMessageActions().filter(function (a) { return a.id === id })[0]
        if (!act || typeof act.onClick !== 'function') return
        var idx = +b.closest('.msg').getAttribute('data-idx')
        var m = activeChat() && activeChat().messages[idx]
        if (m) { try { act.onClick(m) } catch (e) { toast('插件出错：' + e.message) } }
      }
    })
    // 代码块「保存」按钮 + 插件动作需要的 data-idx
    messagesEl.querySelectorAll('.msg').forEach(function (n, i) { n.setAttribute('data-idx', i) })
    messagesEl.querySelectorAll('.code-head').forEach(function (head) {
      if (head.querySelector('.save-code')) return
      var btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'copy save-code'
      btn.textContent = '保存'
      btn.title = '存为文件到资料库'
      head.appendChild(btn)
      btn.onclick = function () {
        var wrap = btn.closest('.code-wrap')
        var pre = wrap && wrap.querySelector('pre.code')
        if (!pre) return
        var text = pre.querySelector('code') ? pre.querySelector('code').textContent : ''
        var lang = pre.getAttribute('data-lang') || 'text'
        var c = activeChat()
        var f = window.Library && Library.add({
          content: text, lang: lang, auto: false, chatTitle: (c && c.title) || 'chat'
        })
        btn.textContent = f ? '已保存' : '失败'
        setTimeout(function () { btn.textContent = '保存' }, 1400)
        updateEntryCounts()
      }
    })
    messagesEl.querySelectorAll('.msg').forEach(function (element, index) {
      var message = activeChat() && activeChat().messages[index]
      bindToolCallToggles(element, message)
    })
    // 信息按钮：显示消息详细信息
    messagesEl.querySelectorAll('[data-info]').forEach(function (b) {
      b.onclick = function () {
        var idx = +b.getAttribute('data-info')
        var m = activeChat().messages[idx]
        if (!m) return
        var lines = []
        lines.push('角色：' + (m.role === 'user' ? '用户' : '助手'))
        if (m.at) {
          lines.push('时间：' + new Date(m.at).toLocaleString())
        }
        if (m.role === 'assistant') {
          if (m.model) lines.push('模型：' + m.model)
          if (m.effort) lines.push('思考强度：' + m.effort)
          if (m.usage) {
            var u = m.usage
            if (u.prompt_tokens != null) lines.push('输入 Token：' + u.prompt_tokens)
            if (u.completion_tokens != null) lines.push('输出 Token：' + u.completion_tokens)
            if (u.total_tokens != null) lines.push('总 Token：' + u.total_tokens)
              var rt = (u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens) || (u.output_token_details && u.output_token_details.reasoning_tokens)
              if (rt != null) lines.push('推理 Token：' + rt)
          }
          // 性能指标
          if (m.ttft != null) lines.push('首字延迟(TTFT)：' + m.ttft + ' ms')
          if (m.firstTokenAt && m.endAt) {
            lines.push('总耗时：' + (m.endAt - m.at) + ' ms')
            var genMs = m.endAt - m.firstTokenAt
            lines.push('生成耗时：' + genMs + ' ms')
            if (m.usage && m.usage.completion_tokens && genMs > 0) {
              var tps = (m.usage.completion_tokens / (genMs / 1000)).toFixed(1)
              lines.push('生成速度：' + tps + ' token/s')
            }
          }
        }
        var clean = sanitizeContent(m.content)
        var vis = visibleText(clean)
        lines.push('字符数：' + (vis ? vis.length : 0))
        if (m.reason) lines.push('结束原因：' + m.reason)
        showMessageInfo(lines.join('\n'))
      }
    })
    messagesEl.querySelectorAll('[data-regen]').forEach(function (b) {
      b.onclick = function () {
        var c = activeChat()
        if (!c || state.streaming) return
        c.messages.pop()
        saveAll()
        renderMessages()
        if (c.messages.length && c.messages[c.messages.length - 1].role === 'user') streamReply(c)
      }
    })
    messagesEl.querySelectorAll('[data-copymsg]').forEach(function (b) {
      b.onclick = function () {
        var m = activeChat().messages[+b.getAttribute('data-copymsg')]
        if (!m) return
        // 复制给用户看的是正文，不要带上思考链标记
        copyText(visibleText(sanitizeContent(m.content)))
        b.textContent = '已复制'
        setTimeout(function () { b.textContent = '复制' }, 1200)
      }
    })
    messagesEl.querySelectorAll('.code-head .copy:not(.save-code)').forEach(function (b) {
      b.onclick = function () {
        var wrap = b.closest('.code-wrap')
        var code = wrap ? wrap.querySelector('code') : null
        copyText(code ? code.textContent : '')
        b.textContent = '已复制'
        setTimeout(function () { b.textContent = '复制' }, 1200)
      }
    })
  }

  /* ---------------- Monaco 文件预览语言映射 ---------------- */
  var MONACO_LANGS = {
    javascript: 'javascript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
    typescript: 'typescript', ts: 'typescript', tsx: 'typescript',
    python: 'python', py: 'python',
    java: 'java', c: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', h: 'cpp', hpp: 'cpp',
    csharp: 'csharp', cs: 'csharp', 'c#': 'csharp',
    go: 'go', golang: 'go',
    rust: 'rust', rs: 'rust',
    php: 'php', ruby: 'ruby', rb: 'ruby',
    sql: 'sql', mysql: 'sql', postgresql: 'sql', sqlite: 'sql',
    shell: 'shell', bash: 'shell', sh: 'shell', zsh: 'shell', console: 'shell',
    json: 'json', jsonc: 'json', yaml: 'yaml', yml: 'yaml', toml: 'ini', ini: 'ini',
    xml: 'xml', html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'less',
    markdown: 'markdown', md: 'markdown',
    kotlin: 'kotlin', kt: 'kotlin', swift: 'swift', dart: 'dart',
    lua: 'lua', perl: 'perl', r: 'r', scala: 'scala',
    dockerfile: 'dockerfile', docker: 'dockerfile',
    plaintext: 'plaintext', text: 'plaintext', txt: 'plaintext',
    diff: 'diff', graphql: 'graphql', handlebars: 'handlebars', vue: 'html', objectivec: 'objective-c'
  }
  function monacoLang(name) {
    var k = String(name || '').trim().toLowerCase()
    return MONACO_LANGS[k] || (k ? null : 'plaintext')
  }
  /* ---------------- KaTeX 渲染 ----------------
   * KaTeX 是 defer 脚本，app.js 首屏 boot 时可能还没就绪；
   * 统一走 renderMath，并在 window load 后补渲染一次首屏。 */
  var MATH_DELIMS = [
    { left: '$$', right: '$$', display: true },
    { left: '\\[', right: '\\]', display: true },
    { left: '\\(', right: '\\)', display: false },
    { left: '$', right: '$', display: false }
  ]
  function renderMath(root) {
    if (!window.renderMathInElement || !root) return
    try {
      window.renderMathInElement(root, {
        delimiters: MATH_DELIMS,
        throwOnError: false,
        ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code', 'option', 'annotation']
      })
    } catch (e) {
      console.warn('KaTeX 渲染失败', e)
    }
  }
  window.__onMathReady = function () { renderMath(messagesEl) }

  function copyText(t) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(t).then(function () {
        return true
      }, function () {
        return fallbackCopyText(t)
      })
    }
    return fallbackCopyText(t)
  }

  function fallbackCopyText(t) {
    var ta = document.createElement('textarea')
    ta.value = t
    document.body.appendChild(ta)
    ta.select()
    var copied = false
    try { copied = document.execCommand('copy') } catch (e) {}
    document.body.removeChild(ta)
    return copied
  }

  /** 把 Markdown 文本转成纯文本，去掉 # ** []() 等标记，只保留可读内容 */
  function markdownToPlainText(md) {
    if (!md) return ''
    var text = String(md)
    // 代码块围栏：保留内容，只移除 ``` 标记
    text = text.replace(/```[\s\S]*?```/g, function (block) {
      return block.replace(/^```\w*\n/, '').replace(/\n```$/, '\n')
    })
    // 行内代码标记
    text = text.replace(/`([^`]*)`/g, '$1')
    // 链接 [text](url) -> text
    text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // 图片 ![alt](url) -> alt 或空
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    // 标题前缀 #, ##, etc.
    text = text.replace(/^#{1,6}\s+/gm, '')
    // 引用前缀 >
    text = text.replace(/^>\s*/gm, '')
    // 无序列表 - * +
    text = text.replace(/^[\s]*[-*+]\s+/gm, '')
    // 有序列表 1. 2.
    text = text.replace(/^[\s]*\d+\.\s+/gm, '')
    // 粗体 **text**
    text = text.replace(/\*\*(.*?)\*\*/g, '$1')
    // 斜体 *text* （不匹配已处理的粗体）
    text = text.replace(/\*(.*?)\*/g, '$1')
    // 删除线 ~~text~~
    text = text.replace(/~~(.*?)~~/g, '$1')
    // 分隔线 ---
    text = text.replace(/^[-*_]{3,}\s*$/gm, '')
    // 合并多余空行
    text = text.replace(/\n{3,}/g, '\n\n')
    return text.trim()
  }

  function scrollToBottom() {
    requestAnimationFrame(function () {
      // 只有当用户已经在底部附近（距离底部 < 100px）时才自动滚动到底部
      // 这样用户向上滚动查看历史时不会被强制拉回底部
      var threshold = 100
      var atBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < threshold
      if (atBottom) {
        messagesEl.scrollTop = messagesEl.scrollHeight
      }
    })
  }

  /** 用户发送消息后，把视口立即跳到该用户消息的位置（而不是底部），
   *  尤其是用户正在上方翻看历史时，保证能看到自己刚发的消息和回复。
   *  临时禁用 CSS 平滑动画瞬时到位，避免与流式期间的 scrollToBottom 动画竞争 */
  function scrollToLastUserMessage() {
    requestAnimationFrame(function () {
      var msgs = messagesEl.querySelectorAll('.msg.user')
      var last = msgs[msgs.length - 1]
      if (!last) return
      var rect = last.getBoundingClientRect()
      var base = messagesEl.getBoundingClientRect()
      messagesEl.style.scrollBehavior = 'auto'
      messagesEl.scrollTop = Math.max(messagesEl.scrollTop + rect.top - base.top - 8, 0)
      messagesEl.style.scrollBehavior = ''
    })
  }

  function autoGrow() {
    inputEl.style.height = 'auto'
    inputEl.style.height = Math.min(inputEl.scrollHeight, 200) + 'px'
  }

  /* ---------------- 顶栏：模型下拉（按分组） ---------------- */

  function renderModelSelect() {
    var sel = $('model-select')
    var html = ''
    var cur = modelValue(state.active)

    // 分组 1：免费（服务端模型）—— 仅当确实获取到免费模型时才显示
    var freeList = (state.freeModels && state.freeModels.length) ? state.freeModels : []
    if (freeList.length) {
      html += '<optgroup label="免费">'
      freeList.forEach(function (m) {
        html += '<option value="server:' + esc(m) + '"' + (cur === 'server:' + m ? ' selected' : '') + '>' + esc(m) + '</option>'
      })
      html += '</optgroup>'
    }

    // 分组 1.5：排队模型（服务端固定模型列表，不走 /api/models 自动获取）
    var nimList = (state.serverConfig && state.serverConfig.nimHasKey && state.serverConfig.nimModels) ? state.serverConfig.nimModels : []
    if (nimList.length) {
      html += '<optgroup label="排队模型">'
      nimList.forEach(function (m) {
        var displayName = m.split('/').pop()
        html += '<option value="nim:' + esc(m) + '"' + (cur === 'nim:' + m ? ' selected' : '') + '>' + esc(displayName) + '</option>'
      })
      html += '</optgroup>'
    }

    // 分组 2+：用户添加的提供商
    state.providers.forEach(function (p) {
      if (!p.models || !p.models.length) return
      html += '<optgroup label="' + esc(p.name || '提供商') + '">'
      p.models.forEach(function (m) {
        var mid = typeof m === 'string' ? m : m.id
        var v = p.id + ':' + mid
        html += '<option value="' + esc(v) + '"' + (cur === v ? ' selected' : '') + '>' + esc(mid) + '</option>'
      })
      html += '</optgroup>'
    })

    sel.innerHTML = html
    sel.value = cur
    if (sel.value !== cur) {
      // 当前选中模型已不存在，优先回落到免费模型，否则回落到第一个自定义提供商
      if (freeList.length) {
        state.active = { type: 'server', model: freeList[0] }
      } else if (nimList.length) {
        state.active = { type: 'nim', model: nimList[0] }
      } else {
        var firstProvider = null
        for (var pi = 0; pi < state.providers.length; pi++) {
          var pp = state.providers[pi]
          if (pp.models && pp.models.length) {
            firstProvider = pp
            break
          }
        }
        if (firstProvider) {
          var firstModel = firstProvider.models[0]
          state.active = { type: 'provider', pid: firstProvider.id, model: (typeof firstModel === 'string' ? firstModel : firstModel.id) }
        } else {
          state.active = { type: 'server', model: '' }
        }
      }
      sel.value = modelValue(state.active)
      saveAll()
      // 回落到的模型可能与之前的思考强度档位不同，同步刷新滑条
      initThinkingEffort()
    }
    renderModelPickerOptions()
  }

  function modelValue(a) {
    if (!a) return ''
    if (a.type === 'nim') return 'nim:' + (a.model || '')
    return a.type === 'server' ? 'server:' + (a.model || '') : (a.pid || '') + ':' + (a.model || '')
  }

  /** 获取当前选中模型支持的 thinking_effort 等级列表 */
  var DEFAULT_THINKING_EFFORTS = ['off', 'low', 'medium', 'high']
  var REASONING_EFFORTS = ['none', 'low', 'high', 'max']
  var EFFORT_ALIASES = { none: 'off', off: 'none', max: 'high', medium: 'high' }
  var EFFORT_LABELS = {
    off: '关闭', none: '关闭', minimal: '最低', low: '低', medium: '中等',
    high: '高', xhigh: '极高', max: '最大'
  }
  var modelEffortOverrides = LS.get('modelEffortOverrides', {})
  if (!modelEffortOverrides || typeof modelEffortOverrides !== 'object' || Array.isArray(modelEffortOverrides)) {
    modelEffortOverrides = {}
  }

  function normalizeEffortList(values) {
    if (typeof values === 'string') values = values.split(/[,\s]+/)
    if (!Array.isArray(values)) return null
    var supported = values.map(function (value) {
      return String(value || '').toLowerCase().trim().replace(/^['"]+|['"]+$/g, '')
    })
      .filter(function (value, index, list) {
        return /^(off|none|minimal|low|medium|high|xhigh|max)$/.test(value) && list.indexOf(value) === index
      })
    return supported.length ? supported : null
  }

  function modelEffortKey(active) {
    return active ? modelValue(active) : ''
  }

  function inferModelEfforts(active) {
    var model = String(active && active.model || '').toLowerCase()
    if (/(^|\/)(o[134](?:-|$)|gpt-5(?:-|$))/.test(model) ||
      /(^|\/)deepseek|(^|\/)reasoning/.test(model)) {
      // DeepSeek（deepseek-chat / deepseek-reasoner / deepseek-v4* 等）与
      // OpenAI o1/o3/gpt-5 系列都使用 none/low/high/max 这套推理档位
      return REASONING_EFFORTS.slice()
    }
    return DEFAULT_THINKING_EFFORTS.slice()
  }

  function getModelThinkingEffort(active) {
    if (!active) return DEFAULT_THINKING_EFFORTS.slice()
    var key = modelEffortKey(active)
    var overridden = normalizeEffortList(modelEffortOverrides[key])
    if (overridden) return overridden

    var modelInfo = null
    if (active.type === 'server') {
      // 优先用上游 /api/models 返回的思考强度档位；其次用 MODEL_PARAMS 静态配置
      var upstreamEfforts = state.freeModelEfforts && state.freeModelEfforts[active.model]
      if (normalizeEffortList(upstreamEfforts)) return normalizeEffortList(upstreamEfforts)
      modelInfo = getModelParams(active.model)
    } else if (active.type === 'nim') {
      modelInfo = getModelParams(active.model)
      if (modelInfo.supports_thinking === false) return ['off']
    } else {
      var provider = state.providers.filter(function (item) { return item.id === active.pid })[0]
      var models = provider && provider.models || []
      modelInfo = models.filter(function (item) { return (typeof item === 'string' ? item : item.id) === active.model })[0]
    }
    if (typeof modelInfo === 'string') return inferModelEfforts(active)
    modelInfo = modelInfo || {}
    var capabilities = modelInfo.capabilities || {}
    var metadata = modelInfo.metadata || {}
    var declared = normalizeEffortList(
      modelInfo.thinking_effort || modelInfo.reasoning_effort ||
      capabilities.thinking_effort || capabilities.reasoning_effort ||
      metadata.thinking_effort || metadata.reasoning_effort
    )
    return declared || inferModelEfforts(active)
  }

  function rememberModelEfforts(active, effortList) {
    var normalized = normalizeEffortList(effortList)
    if (!active || !normalized) return false
    modelEffortOverrides[modelEffortKey(active)] = normalized
    LS.set('modelEffortOverrides', modelEffortOverrides)
    updateThinkingEffortUI(normalized)
    return true
  }

  function updateThinkingEffortValue(active, effortList, currentEffort) {
    var normalized = normalizeEffortList(effortList) || inferModelEfforts(active)
    var current = String(currentEffort || '')
    if (normalized.indexOf(current) >= 0) return current
    var replacement = EFFORT_ALIASES[current]
    if (replacement && normalized.indexOf(replacement) >= 0) return replacement
    if (current === 'medium' && normalized.indexOf('high') >= 0) return 'high'
    if (current === 'high' && normalized.indexOf('max') >= 0) return 'max'
    return normalized[0]
  }

  /** 获取模型参数（上下文窗口、最大输出等） */
  function getModelParams(modelId) {
    if (!modelId || !state.serverConfig?.modelParams) return {}
    return state.serverConfig.modelParams[modelId] || {}
  }

  /** 根据 thinking_effort 等级更新滑动条显示 */
  function updateThinkingEffortUI(effortList) {
    var slider = $('s-thinking')
    var label = $('s-thinking-label')
    if (!slider || !label) return

    effortList = normalizeEffortList(effortList) || DEFAULT_THINKING_EFFORTS
    var currentEffort = updateThinkingEffortValue(state.active, effortList, state.settings.thinkingEffort)
    var currentVal = effortList.indexOf(currentEffort)
    slider.max = effortList.length - 1
    slider.value = currentVal
    label.textContent = EFFORT_LABELS[currentEffort] || currentEffort

    // 保存当前选择
    state.settings.thinkingEffort = currentEffort
    saveAll()
    // 输入区选择器同步
    syncEffortChip()
    renderEffortSlider()
  }

  /** 获取当前滑动条对应的 thinking_effort 值 */
  function getCurrentThinkingEffort() {
    var slider = $('s-thinking')
    if (!slider) return state.settings.thinkingEffort || 'off'
    var active = state.active
    var effortList = getModelThinkingEffort(active)
    var idx = parseInt(slider.value, 10)
    return effortList[idx] || effortList[0] || 'off'
  }

  var effortAnimationTimer = null

  /** 同步模型与思考强度选择器的当前值 */
  function syncEffortChip() {
    var chip = $('effort-chip-label')
    var model = $('model-picker-label')
    var effort = getCurrentThinkingEffort()
    if (chip) chip.textContent = EFFORT_LABELS[effort] || effort
    var displayModel = state.active && state.active.model ? state.active.model.split('/').pop() : '选择模型'
    if (model) model.textContent = displayModel
    if ($('effort-chip')) {
      $('effort-chip').setAttribute('aria-label', '当前模型 ' + displayModel + '，思考强度 ' + (EFFORT_LABELS[effort] || effort))
    }
  }

  function renderModelPickerOptions() {
    var list = $('model-options-list')
    var select = $('model-select')
    if (!list || !select) return
    var html = ''
    Array.prototype.forEach.call(select.children, function (group) {
      if (group.tagName !== 'OPTGROUP') return
      html += '<div class="model-option-group"><div class="model-option-group-label">' + esc(group.label) + '</div>'
      Array.prototype.forEach.call(group.children, function (option) {
        html += '<button type="button" class="picker-option model-option' + (option.selected ? ' selected' : '') + '" data-model-value="' + esc(option.value) + '"' +
          (option.selected ? ' aria-current="true"' : '') + '><span>' + esc(option.textContent) + '</span>' +
          (option.selected ? '<span class="picker-check" aria-hidden="true">✓</span>' : '') + '</button>'
      })
      html += '</div>'
    })
    list.innerHTML = html || '<div class="picker-empty">暂无可用模型</div>'
  }

  /** 同步思考强度滑条、刻度和当前档位 */
  function renderEffortSlider() {
    var box = $('effort-ticks')
    var slider = $('s-thinking')
    var label = $('s-thinking-label')
    if (!box || !slider || !label) return
    var effortList = getModelThinkingEffort(state.active)
    var current = getCurrentThinkingEffort()
    var currentIndex = effortList.indexOf(current)
    if (currentIndex < 0) currentIndex = 0
    slider.max = Math.max(0, effortList.length - 1)
    slider.value = currentIndex
    label.textContent = EFFORT_LABELS[effortList[currentIndex]] || effortList[currentIndex]
    slider.setAttribute('aria-valuetext', label.textContent)
    slider.style.setProperty('--effort-progress', (effortList.length > 1 ? currentIndex / (effortList.length - 1) * 100 : 0) + '%')
    box.innerHTML = effortList.map(function (effort, index) {
      var selected = index === currentIndex
      var position = effortList.length > 1 ? index / (effortList.length - 1) * 100 : 50
      return '<button type="button" class="effort-tick' + (selected ? ' on' : '') + '" data-effort-index="' + index + '" style="left:' + position + '%"' +
        (selected ? ' aria-current="true"' : '') + '><span class="effort-tick-dot"></span><span class="effort-tick-label">' +
        esc(EFFORT_LABELS[effort] || effort) + '</span></button>'
    }).join('')
    box.setAttribute('role', 'group')
    box.setAttribute('aria-label', '思考强度刻度')
  }

  function openEffortPopover() {
    var pop = $('effort-popover')
    if (!pop) return
    pop.classList.remove('is-closing')
    renderModelPickerOptions()
    renderEffortSlider()
    pop.hidden = false
    var chip = $('effort-chip')
    if (chip) chip.setAttribute('aria-expanded', 'true')
  }

  function closeEffortPopover() {
    var pop = $('effort-popover')
    if (!pop) return
    if (pop.hidden || pop.classList.contains('is-closing')) return
    pop.classList.add('is-closing')
    var chip = $('effort-chip')
    if (chip) chip.setAttribute('aria-expanded', 'false')
    setTimeout(function () {
      if (chip && chip.getAttribute('aria-expanded') === 'true') return
      pop.hidden = true
      pop.classList.remove('is-closing')
    }, 120)
  }

  // 免费模型兜底列表（当 /api/models 返回为空或不可用时）
  var KNOWN_FREE_MODELS = ['deepseek-v4.1-flash-1214-free']

  async function refreshFreeModels() {
    try {
      var r = await fetch('/api/models')
      var d = await r.json()
      var models = d.data || []
      // 兜底：上游返回为空时，使用已知免费模型列表
      state.freeModels = models.length ? models : KNOWN_FREE_MODELS
      // 保存上游声明的思考强度档位（模型名 -> 数组），供滑条标签动态渲染
      state.freeModelEfforts = (d.efforts && typeof d.efforts === 'object') ? d.efforts : {}
    } catch (e) {
      state.freeModels = KNOWN_FREE_MODELS
      state.freeModelEfforts = {}
    }
    // 免费模型不可用时，隐藏设置里的「默认免费模型」字段
    var freeLabel = null
    try {
      freeLabel = document.querySelector('label:has(#s-model)')
    } catch (e) {
      var sm = $('s-model')
      freeLabel = sm && sm.closest ? sm.closest('label') : null
    }
    if (freeLabel) {
      freeLabel.style.display = state.freeModels.length ? '' : 'none'
    }
    renderModelSelect()
    // 上游声明的思考强度档位可能变化（state.freeModelEfforts），同步刷新滑条
    initThinkingEffort()
    // 同步设置里的 datalist
    var dl = $('model-options')
    if (dl) dl.innerHTML = (state.freeModels || []).map(function (m) { return '<option value="' + esc(m) + '">' }).join('')
  }

  async function refreshServerStatus() {
    try {
      var r = await fetch('/api/config')
      var d = await r.json()
      state.serverConfig = d
      var badge = $('key-badge')
      if (d.hasKey) {
        badge.textContent = '免费可用'
        badge.classList.add('ok')
      } else if (d.nimHasKey) {
        badge.textContent = '排队模型可用'
        badge.classList.add('ok')
      } else {
        badge.textContent = '服务器未配 Key'
        badge.classList.remove('ok')
      }
    } catch (e) {
      $('key-badge').textContent = '服务器异常'
    }
  }

  /* ---------------- 对话请求 ---------------- */

  function buildMessages(chat) {
    var arr = []
    var sys = (state.settings.system && state.settings.system.trim()) || '你是一个有用的AI助手。'
    // 明确要求模型不要输出内部标记和推理过程
    sys += '\n\n重要：直接给出最终答案，不要输出任何内部标签（如 <|channel|> <|analysis|> <assistant> 等），不要输出你的思考过程或分析笔记。'
    // 富媒体组件：当内容适合可视化时，输出 ```widget JSON 块，前端会渲染成卡片/表格/图表。
    // 受设置里的「富媒体回复」开关控制（默认开启）
    if (state.settings.richMedia !== false) {
      sys += '\n\n【富媒体组件】当回答包含对比、流程步骤、数据指标或列表时，你可以用 widget 代码块输出可视化组件（系统会自动渲染成卡片，用户无需任何操作）。仅在确实能提升可读性时使用，普通回答仍用常规 Markdown。语法是三个反引号加 widget，然后一行 JSON，再用三个反引号闭合。支持的类型：'
      sys += '\n- compare 对比表：{"type":"compare","title":"标题","columns":["列1","列2"],"rows":[["a","b"]],"highlights":[0]}'
      sys += '\n- flow 流程步骤：{"type":"flow","title":"标题","steps":[{"title":"步骤","desc":"说明"}]}'
      sys += '\n- chart 柱状图：{"type":"chart","title":"标题","unit":"","items":[{"label":"A","value":10}]}'
      sys += '\n- cards 卡片：{"type":"cards","title":"标题","cards":[{"title":"标题","body":"内容","badge":"标签"}]}'
      sys += '\n- kpi 指标卡：{"type":"kpi","title":"标题","items":[{"label":"名称","value":"12","hint":"说明"}]}'
      sys += '\nJSON 必须是合法且可被 JSON.parse 解析的；字段值都用字符串文本，不要写 HTML 或脚本。'
    }
    // 联网搜索引导：聊天模式下打开开关 = 向 AI 暴露 web_search 工具，是否调用由 AI 判断
    var hasWebSearch = (window.Plugins && Plugins.tools && Plugins.tools.list &&
      Plugins.tools.list().some(function (t) { return t && t.function && t.function.name === 'web_search' }))
    if (hasWebSearch) {
      if (currentMode() === 'chat' && state.settings.webSearch !== false) {
        sys += '\n\n【联网搜索：已开启】web_search 工具已可用。是否调用由你判断：涉及时效性信息（新闻、价格、天气、近期事件、最新政策/版本）、你不确定的事实或需要外部数据时主动调用检索，并在回答中注明信息来源；普通常识性对话无需调用。'
      } else {
        sys += '\n\n【联网搜索】你具备 web_search 工具。当问题涉及时效性信息（新闻、价格、天气、近期事件、最新政策/版本）、你不确定的事实或需要外部数据时，主动调用 web_search 检索后再回答；普通常识性对话无需搜索。'
      }
    }
    arr.push({ role: 'system', content: sys })
    chat.messages.forEach(function (m) {
      // 工具消息：保留 tool_call_id 和 name，内容按需清洗
      if (m.role === 'tool') {
        arr.push({ role: 'tool', tool_call_id: m.tool_call_id, name: m.name, content: m.content })
        return
      }
      // 助手消息如果有 tool_calls，保留 tool_calls 结构
      if (m.tool_calls && m.tool_calls.length) {
        arr.push({ role: 'assistant', content: m.content || null, tool_calls: m.tool_calls })
        return
      }
      // 普通消息：去掉思考段
      var content = m.role === 'assistant' ? visibleText(sanitizeContent(m.content)) : sanitizeContent(m.content)
      if (content) arr.push({ role: m.role, content: content })
    })
    return arr
  }

  /** 按当前选中模型发请求（onQueueNotice：429 自动重试时回调，用于在 UI 上显示「排队中」） */
  function requestChat(messages, onDelta, signal, onUsage, tools, onToolCalls, onEventLog, allowForceTools, onQueueNotice) {
    var a = state.active
    var temperature = typeof state.settings.temperature === 'number' ? state.settings.temperature : 0.7
    var thinkingEffort = getCurrentThinkingEffort()
    var bodyObj = {
      model: a.model,
      messages: messages,
      temperature: temperature,
      thinking_effort: thinkingEffort,
      stream: true
    }
    if (a && a.type === 'nim') bodyObj.channel = 'nim'
    if (tools && tools.length) {
      bodyObj.tools = tools
      // 只有工作模式强制工具；聊天模式下联网开关只是"暴露工具"，tool_choice=auto，
      // 是否调用 web_search 由模型自行判断（回传工具结果的轮次也必须是 auto）。
      var forceTools = allowForceTools !== false && currentMode() === 'workbench'
      bodyObj.tool_choice = forceTools ? 'required' : 'auto'
    }

    // 429 自动排队重试：最多 5 次，指数递增等待（5s/10s/15s/20s/25s）。
    // 重试期间通过 onQueueNotice 通知 UI 显示「排队中」；一旦收到过任何流内容则不再重试
    //（避免重复输出），直接把错误抛给上层。
    var MAX_QUEUE_RETRY = 5
    var queueRetryCount = 0
    var gotDelta = false
    function trackDelta(text) { gotDelta = true; onDelta(text) }
    function isQueueError(error) {
      return error && error.name !== 'AbortError' &&
        (error.status === 429 || /(^|[^\d])429[^\d]/.test(String(error && error.message || '').slice(0, 40)))
    }
    function withQueueRetry(runOnce) {
      function attempt() {
        return runOnce().catch(function (error) {
          if (!isQueueError(error) || gotDelta || queueRetryCount >= MAX_QUEUE_RETRY) throw error
          queueRetryCount++
          if (typeof onQueueNotice === 'function') {
            try { onQueueNotice(queueRetryCount, MAX_QUEUE_RETRY) } catch (e) {}
          }
          return new Promise(function (resolve) { setTimeout(resolve, 5000 * queueRetryCount) }).then(attempt)
        })
      }
      return attempt()
    }

    var retriedEffort = false
    function fetchWithEffortFallback(url, init) {
      return withQueueRetry(function () {
        return fetchSSE(url, init, trackDelta, signal, onUsage, onToolCalls, onEventLog).catch(function (error) {
          if (retriedEffort) throw error
          var supported = extractEffortListFromError(error)
          if (!supported) throw error
          retriedEffort = true
          rememberModelEfforts(a, supported)
          bodyObj.thinking_effort = getCurrentThinkingEffort()
          toast('已按当前模型支持的思考强度自动调整并重试')
          return fetchSSE(url, Object.assign({}, init, { body: JSON.stringify(bodyObj) }), trackDelta, signal, onUsage, onToolCalls, onEventLog)
        })
      })
    }

    if (a && a.type === 'provider') {
      var p = state.providers.filter(function (x) { return x.id === a.pid })[0]
      if (!p) return Promise.reject(new Error('提供商不存在，请在设置里重新选择模型'))
      var base = (p.baseURL || '').trim().replace(/\/+$/, '')
      if (!base) return Promise.reject(new Error('该提供商没填域名'))
      if (!p.apiKey) return Promise.reject(new Error('该提供商没填令牌'))
      return fetchWithEffortFallback(base + '/chat/completions', {
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + p.apiKey
        },
        body: JSON.stringify(bodyObj)
      }, onDelta, signal, onUsage, onToolCalls, onEventLog)
    }

    // 免费模型：走服务器代理
    return fetchWithEffortFallback('/api/chat', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyObj)
    }, onDelta, signal, onUsage, onToolCalls, onEventLog)
  }

  function extractEffortListFromError(error) {
    var text = String(error && (error.body || error.message) || '')
    // 兼容两种上游报错格式：
    //   ... thinking_effort must be one of: off, low, high, max
    //   Supported values are: none, low, high, max（DeepSeek 风格，字段名可能不在同一句）
    var re = /(?:reasoning_effort|thinking_effort)[\s\S]{0,120}?(?:must\s+be\s+one\s+of|supported\s+values\s+(?:are|include)|allowed\s+values\s*(?:are|include)?)\s*[:：]?\s*([a-z0-9_'",\s-]+)/i
    var match = text.match(re)
    if (!match) {
      // 字段名不在报错里时，退一步只认“Supported values are: ...”这类整句
      match = text.match(/(?:supported|allowed)\s+values\s+(?:are|include)\s*[:：]?\s*([a-z0-9_'",\s-]+)/i)
    }
    if (!match) return null
    return normalizeEffortList(match[1].split(/[\s,]+/))
  }

  /** 各家 OpenAI 兼容端的推理字段不统一，这里归一成一段文本
   *  DeepSeek/Kimi: delta.reasoning_content
   *  OpenRouter/Qwen: delta.reasoning 或 delta.reasoning_details[]
   *  部分网关: delta.thinking
   */
  function pickReasoning(d) {
    if (!d) return ''
    if (typeof d.reasoning_content === 'string') return d.reasoning_content
    if (typeof d.reasoning === 'string') return d.reasoning
    if (typeof d.thinking === 'string') return d.thinking
    var rd = d.reasoning_details
    if (typeof rd === 'string') return rd
    if (Array.isArray(rd)) {
      return rd
        .map(function (x) {
          if (typeof x === 'string') return x
          if (!x) return ''
          if (typeof x.text === 'string') return x.text
          if (typeof x.summary === 'string') return x.summary
          // {summary:[{text/content}]} 嵌套形态：直接 join 数组会得到 [object Object]
          if (Array.isArray(x.summary)) {
            return x.summary.map(function (s) { return (s && (s.text || s.content)) || '' }).join('')
          }
          return typeof x.content === 'string' ? x.content : ''
        })
        .join('')
    }
    return ''
  }

  function fetchSSE(url, init, onDelta, signal, onUsage, onToolCalls, onEventLog) {
    return fetch(url, Object.assign({ method: 'POST' }, init, { signal: signal })).then(function (res) {
      if (!res.ok || !res.body) {
        return res.text().then(function (t) {
          var msg = t
          try {
            var data = JSON.parse(t)
            msg = data.error && data.error.message || data.message || t
          } catch (e) {}
          var error = new Error('HTTP ' + res.status + '：' + String(msg).slice(0, 500))
          error.status = res.status
          error.body = t
          throw error
        })
      }
      var reader = res.body.getReader()
      var dec = new TextDecoder()
      var buf = ''
      var full = ''
      var toolCalls = {} // index -> {id, name, arguments}
      var phase = 'answer' // 'think' | 'answer'：把独立推理字段归一成 <thinking> 包裹的正文

      function push(text) {
        if (!text) return
        full += text
        onDelta(text)
      }
      function openThink() {
        if (phase !== 'think') {
          phase = 'think'
          push('<thinking>\n')
        }
      }
      function closeThink() {
        if (phase === 'think') {
          phase = 'answer'
          push('\n</thinking>\n\n')
        }
      }
      function recordThinking(text) {
        if (onEventLog && text) {
          onEventLog({ kind: 'thinking', text: text })
        }
      }
      function recordText(text) {
        if (onEventLog && text) {
          onEventLog({ kind: 'text', text: text })
        }
      }
      function recordToolCall(index) {
        if (onEventLog) {
          onEventLog({ kind: 'tool_call', index: index, timestamp: Date.now() })
        }
      }

      function pump() {
        return reader.read().then(function (r) {
          if (r.done) {
            closeThink()
            if (onEventLog) onEventLog({ kind: 'done' })
            return { full: full, toolCalls: Object.values(toolCalls) }
          }
          buf += dec.decode(r.value, { stream: true })
          var blocks = buf.split(/\r?\n\r?\n/)
          buf = blocks.pop()
          for (var i = 0; i < blocks.length; i++) {
            var lines = blocks[i].split(/\r?\n/)
            for (var j = 0; j < lines.length; j++) {
              var line = lines[j]
              if (line.indexOf('data:') !== 0) continue
              var data = line.slice(5).trim()
              if (data === '[DONE]' || !data) continue
              try {
                var chunk = JSON.parse(data)
                // 捕获 usage 信息
                if (chunk.usage && onUsage) {
                  onUsage(chunk.usage)
                }
                var delta = chunk.choices && chunk.choices[0] && (chunk.choices[0].delta || chunk.choices[0].message)
                if (!delta) continue
                // 处理工具调用（流式参数分片累积）
                if (Array.isArray(delta.tool_calls)) {
                  delta.tool_calls.forEach(function (tc) {
                    if (!tc) return
                    var idx = Number.isInteger(tc.index) ? tc.index : Object.keys(toolCalls).length
                    var isNew = !toolCalls[idx]
                    if (isNew) toolCalls[idx] = { index: idx, id: '', name: '', arguments: '', status: 'streaming', expanded: false }
                    if (tc.id) toolCalls[idx].id += tc.id
                    if (tc.function) {
                      if (tc.function.name) toolCalls[idx].name += tc.function.name
                      if (tc.function.arguments) toolCalls[idx].arguments += tc.function.arguments
                    }
                    if (isNew && onEventLog) recordToolCall(idx)
                  })
                  if (onToolCalls) onToolCalls(Object.keys(toolCalls).map(function (key) { return Object.assign({}, toolCalls[key]) }))
                } else if (delta.function_call) {
                  var legacyTool = toolCalls[0]
                  if (!legacyTool) legacyTool = toolCalls[0] = { index: 0, id: 'legacy-function-call', name: '', arguments: '', status: 'streaming', expanded: false }
                  if (delta.function_call.name) legacyTool.name += delta.function_call.name
                  if (delta.function_call.arguments) legacyTool.arguments += delta.function_call.arguments
                  if (onToolCalls) onToolCalls(Object.keys(toolCalls).map(function (key) { return Object.assign({}, toolCalls[key]) }))
                }
                var finishReason = chunk.choices && chunk.choices[0] && chunk.choices[0].finish_reason
                if (finishReason === 'tool_calls' || finishReason === 'function_call') {
                  Object.keys(toolCalls).forEach(function (key) { toolCalls[key].status = 'requested' })
                  if (onToolCalls) onToolCalls(Object.keys(toolCalls).map(function (key) { return Object.assign({}, toolCalls[key]) }))
                }
                var think = pickReasoning(delta)
                if (think) {
                  openThink()
                  recordThinking(think)
                  push(think)
                }
                if (delta.content) {
                  closeThink()
                  recordText(delta.content)
                  push(delta.content)
                }
              } catch (e) {}
            }
          }
          return pump()
        })
      }
      return pump()
    })
  }

  function send() {
    var text = inputEl.value.trim()
    if (!text) return
    if (state.streaming) {
      // 当前正在流式，排队等待下一轮自动发送
      state.sendQueue.push(text)
      inputEl.value = ''
      autoGrow()
      toast('消息已排队，当前回复结束后自动发送')
      return
    }
    var c = activeChat()
    if (!c) c = newChat(true)
    c.messages.push({ role: 'user', content: text, at: Date.now() })
    if (c.title === '新对话') c.title = text.slice(0, 26) + (text.length > 26 ? '…' : '')
    c.at = Date.now()
    saveAll()
    inputEl.value = ''
    autoGrow()
    renderSidebar()
    renderMessages()
    scrollToLastUserMessage()  // 发消息后视口跳到用户消息位置
    streamReply(c)
  }

  function streamReply(c) {
    state.streaming = true
    state.ctrl = new AbortController()
    setBusy(true)

    var startedAt = Date.now()
    var msg = {
      role: 'assistant',
      content: '',
      at: startedAt,
      model: state.active && state.active.model ? state.active.model : '',
      effort: getCurrentThinkingEffort()
    }
    msg.toolCalls = []
    // 事件日志：按时间顺序记录 thinking / tool_call / content 事件
    msg.eventLog = []
    c.messages.push(msg)
    var msgIndex = c.messages.length - 1
    var node = renderStreamingShell()
    var typingShown = false
    var pluginTools = getPluginTools()
    var tools = currentMode() === 'workbench' ? getWorkbenchTools() : pluginTools
    if (tools && !tools.length) tools = null
    var toolRound = 0

    /** 合并流式事件：连续 thinking/text delta 合并成单个块，工具调用按轮次插入 */
    function handleEvent(e) {
      if (!e) return
      if (e.kind === 'done') {
        var lastDone = msg.eventLog[msg.eventLog.length - 1]
        if (lastDone && lastDone.kind === 'thinking') lastDone.live = false
        renderCurrentMessage()
        return
      }
      if (e.kind === 'thinking') {
        var lastTh = msg.eventLog[msg.eventLog.length - 1]
        if (lastTh && lastTh.kind === 'thinking') {
          lastTh.text += (e.text || '')
          lastTh.live = true
        } else {
          msg.eventLog.push({ kind: 'thinking', text: e.text || '', live: true, idx: (msg._thSeq = (msg._thSeq || 0) + 1) })
        }
      } else if (e.kind === 'text') {
        var lastT = msg.eventLog[msg.eventLog.length - 1]
        if (lastT && lastT.kind === 'thinking') lastT.live = false
        if (lastT && lastT.kind === 'text') lastT.text += (e.text || '')
        else msg.eventLog.push({ kind: 'text', text: e.text || '' })
      } else if (e.kind === 'tool_call') {
        var lastTc = msg.eventLog[msg.eventLog.length - 1]
        if (lastTc && lastTc.kind === 'thinking') lastTc.live = false
        msg.eventLog.push({ kind: 'tool_call', index: e.index, round: toolRound, timestamp: e.timestamp || Date.now() })
      }
      renderCurrentMessage()
    }

    function renderCurrentMessage() {
      var content = node.querySelector('.content')
      var clean = sanitizeContent(msg.content)
      // 多轮工具调用时可能前面已有闭合的思考段，判断当前最后一个思考段是否仍未闭合
      var segs = splitThinking(clean)
      var isThinking = segs.length > 0 && segs[segs.length - 1].kind === 'think' && segs[segs.length - 1].open
      // 基于事件日志按时序渲染：thinking → tool_call → thinking → tool_call ...
      content.innerHTML = renderEventLog(msg.eventLog, msg, c.id + ':' + msgIndex, isThinking)
      bindToolCallToggles(node, msg)
      renderMath(content)
      scrollToBottom()
    }

    function updateToolCalls(calls) {
      if (!typingShown) {
        typingShown = true
        msg.firstTokenAt = Date.now()
        var typing = node.querySelector('.typing')
        if (typing) typing.remove()
      }
      var previousCalls = msg.toolCalls || []
      var otherRounds = previousCalls.filter(function (tool) { return tool.round !== toolRound })
      var currentRound = calls.filter(Boolean).map(function (tool) {
        var previous = previousCalls.filter(function (item) { return item.round === toolRound && item.index === tool.index })[0]
        tool.round = toolRound
        if (previous) {
          tool.expanded = previous.expanded
          if (previous.status === 'executing' || previous.status === 'completed') {
            tool.status = previous.status
            tool.result = previous.result
            tool.error = previous.error
          }
        }
        return tool
      })
      msg.toolCalls = otherRounds.concat(currentRound)
      renderCurrentMessage()
    }

    function updateToolStatus(toolCall, status, result) {
      var tool = (msg.toolCalls || []).filter(function (item) {
        return item.round === toolRound &&
          (toolCall.id ? item.id === toolCall.id : item.index === toolCall.index)
      })[0]
      if (!tool) return
      tool.status = status
      if (result) {
        tool.result = result.result
        tool.error = !!result.error
      }
      renderCurrentMessage()
    }

    /** 429 自动重试期间在消息气泡里显示「排队中」（收到正文后 renderCurrentMessage 会自动覆盖掉） */
    function showQueueNotice(n, max) {
      var content = node.querySelector('.content')
      if (!content) return
      if (!typingShown) {
        typingShown = true
        var tp = node.querySelector('.typing')
        if (tp) tp.remove()
      }
      var q = content.querySelector('.queue-notice')
      if (!q) {
        q = document.createElement('div')
        q.className = 'queue-notice'
        content.appendChild(q)
      }
      q.textContent = '排队中 · 第 ' + n + '/' + max + ' 次自动重试…'
      scrollToBottom()
    }

    /* 把工具执行结果作为一条 tool 消息再给模型，并继续流式（最多 3 轮，避免死循环） */
    async function continueWithTools(toolCalls) {
      toolRound++
      var result = await requestChat(
        buildMessages(c),
        function (delta) {
          if (!typingShown) {
            typingShown = true
            msg.firstTokenAt = Date.now()
            var tp = node.querySelector('.typing')
            if (tp) tp.remove()
          }
          msg.content += delta
          renderCurrentMessage()
        },
        state.ctrl.signal,
        function (usage) { if (usage) msg.usage = usage },
        tools,
        updateToolCalls,
        handleEvent,
        false, // 回传工具结果的轮次不强制工具，让模型生成总结
        showQueueNotice
      )
      return result
    }

    requestChat(
      buildMessages(c),
      function (delta) {
        if (!typingShown) {
          typingShown = true
          msg.firstTokenAt = Date.now()  // 记录首字时间
          var tp = node.querySelector('.typing')
          if (tp) tp.remove()
        }
        msg.content += delta
        renderCurrentMessage()
      },
      state.ctrl.signal,
      function (usage) {
        // 记录 token 用量
        if (usage) {
          msg.usage = usage
        }
      },
      tools,
      updateToolCalls,
      handleEvent,
      undefined,
      showQueueNotice
    )
      .then(async function (result) {
        // 处理工具调用（最多 3 轮）
        var toolCalls = tools ? (result.toolCalls || []) : []
        var rounds = 0
        while (toolCalls.length > 0 && rounds < 3) {
          rounds++
          var executed = []
          for (var i = 0; i < toolCalls.length; i++) {
            var tc = toolCalls[i]
            updateToolStatus(tc, 'executing')
            try {
              var r = await runWorkbenchTool(tc)
              executed.push(r)
              updateToolStatus(tc, 'completed', r)
            } catch (e) {
              var failure = { id: tc.id, name: tc.name, arguments: tc.arguments, result: '工具执行异常：' + (e && e.message ? e.message : String(e)), error: true }
              executed.push(failure)
              updateToolStatus(tc, 'completed', failure)
            }
          }
          // 把本轮 assistant 的 tool_calls 写回历史消息，
          // 否则 buildMessages 只发出孤立的 tool 消息（缺配对的 assistant tool_calls），
          // 上游会行为异常或直接把工具结果当好正文回显。
          msg.tool_calls = toolCalls.map(function (tc) {
            return { id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments } }
          })
          // 把执行结果写入消息历史
          executed.forEach(function (r) {
            var content = JSON.stringify({ id: r.id, name: r.name, arguments: r.arguments, result: r.result })
            c.messages.push({ role: 'tool', tool_call_id: r.id, name: r.name, content: content })
          })
          // 继续对话，让模型基于工具结果生成最终回答
          var result2 = await continueWithTools(executed)
          toolCalls = result2.toolCalls || []
        }
        if (!msg.content) msg.content = result.full || '\uff08\u7a7a\u56fe\u56fe\uff09'
      })
      .catch(function (e) {
        if (e && e.name === 'AbortError') {
          if (!msg.content) msg.content = '\uff08\u5df2\u505c\u6b62\uff09'
        } else {
          msg.error = true
          msg.content = '\u8bf7\u6c42\u5931\u6548\uff1a' + (e && e.message ? e.message : String(e))
        }
      })
      .finally(function () {
        msg.endAt = Date.now()  // 记录结束时间
        if (msg.firstTokenAt) {
          msg.ttft = msg.firstTokenAt - startedAt
        }
        state.streaming = false
        state.ctrl = null
        setBusy(false)
        // 流式结束后所有思考块都不再是「思考中」
        if (msg.eventLog) {
          msg.eventLog.forEach(function (ev) { if (ev.kind === 'thinking') ev.live = false })
        }
        saveAll()
        renderMessages()
        // 资料库：自动收集回复里的代码块（可在设置关闭）
        if (window.Library && state.settings.libraryAuto !== false) {
          try {
            var clean = sanitizeContent(msg.content || '')
            var n = Library.collectFromAssistant(clean, (c && c.title) || 'chat')
            if (n > 0) { toast('\u8d44\u6599\u5e93\uff1a\u5df2\u6536\u96c6 ' + n + ' 个代码块'); updateEntryCounts() }
          } catch (e) {}
        }
        // 插件钩子：回复完成
        if (window.Plugins) { try { Plugins.fire('assistantDone', msg) } catch (e) {} }
        // 流式结束后再次渲染 KaTeX，确保所有公式都被正确处理
        var content = node.querySelector('.content')
        renderMath(content)
        // 自动发送排队中的下一条消息（防御性：即使上述步骤出错也尝试处理队列）
        try {
          if (state.sendQueue.length > 0) {
            var nextText = state.sendQueue.shift()
            inputEl.value = nextText
            autoGrow()
            send()
          }
        } catch (e) {
          console.warn('处理消息队列出错：', e)
        }
      })
  }


  function renderStreamingShell() {
    var inner = messagesEl.querySelector('.messages-inner')
    if (!inner) {
      renderMessages()
      inner = messagesEl.querySelector('.messages-inner')
    }
    var div = document.createElement('div')
    div.className = 'msg assistant streaming'
    div.innerHTML =
      '<div class="avatar">AI</div>' +
      '<div class="body"><div class="role">Meilin</div>' +
      '<div class="content"><div class="typing"><i></i><i></i><i></i></div></div></div>'
    inner.appendChild(div)
    scrollToBottom()
    return div
  }

  function setBusy(b) {
    var btn = $('btn-action')
    var icon = $('btn-action-icon')
    if (b) {
      // 停止状态：显示停止图标
      btn.classList.add('stop')
      icon.innerHTML = '<rect width="12" height="12" rx="2" fill="currentColor"/>'
    } else {
      // 发送状态：显示发送图标
      btn.classList.remove('stop')
      icon.innerHTML = '<path d="M2.5 8h10M9 4.5L12.5 8 9 11.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'
    }
  }

  /* ---------------- 触摸版：附件与语音输入 ---------------- */

  async function attachTextFile() {
    var input = $('attachment-input')
    var file = input.files && input.files[0]
    if (!file) return
    if (file.size > 64 * 1024) {
      toast('文本附件请控制在 64KB 以内')
      input.value = ''
      return
    }
    try {
      var text = await file.text()
      var block = '\n\n【附件：' + file.name + '】\n```text\n' + text + '\n```'
      inputEl.value = (inputEl.value.trim() ? inputEl.value.trim() : '请阅读并处理这个附件：') + block
      autoGrow()
      focusInputIfDesktop()  // 触屏上添加附件后不自动弹软键盘
      toast('已添加 ' + file.name)
    } catch (e) {
      toast('读取附件失败')
    }
    input.value = ''
  }

  var recognition = null

  /* ---------------- 设置：提供商管理 ---------------- */

  function renderProviderList() {
    var box = $('provider-list')
    if (!state.providers.length) {
      box.innerHTML = '<div class="muted tiny">还没添加提供商。在下面填写域名和令牌。</div>'
      return
    }
    box.innerHTML = state.providers
      .map(function (p) {
        return (
          '<div class="provider-item">' +
          '<div class="p-info"><b>' + esc(p.name || '提供商') + '</b>' +
          '<span class="muted tiny">' + esc(p.baseURL || '') + '</span></div>' +
          '<div class="p-meta muted tiny">' + (p.models ? p.models.length : 0) + ' 个模型已接入</div>' +
          '<button class="p-del" data-pdel="' + p.id + '" title="删除提供商">✕</button>' +
          '</div>'
        )
      })
      .join('')
    box.querySelectorAll('[data-pdel]').forEach(function (b) {
      b.onclick = function () {
        var id = b.getAttribute('data-pdel')
        var p = state.providers.filter(function (x) { return x.id === id })[0]
        if (!p) return
        ;(async () => {
          if (!(await confirmDialog('删除提供商「' + (p.name || '未命名') + '」及其接入的模型？'))) return
          state.providers = state.providers.filter(function (x) { return x.id !== id })
          if (state.active && state.active.type === 'provider' && state.active.pid === id) {
            state.active = { type: 'server', model: state.settings.serverModel || '' }
          }
          saveAll()
          renderProviderList()
          renderModelSelect()
          // 当前模型可能已被删除回落，同步刷新思考强度滑条
          initThinkingEffort()
          toast('已删除')
        })()
        return
      }
    })
  }

  /** 拉取提供商的模型列表，渲染 checkbox */
  async function fetchProviderModels() {
    var name = $('p-name').value.trim()
    var base = $('p-base').value.trim().replace(/\/+$/, '')
    var key = $('p-key').value.trim()
    var st = $('p-fetch-status')
    var box = $('p-models')

    if (!base) { st.textContent = '请填写域名'; st.className = 'fetch-status err'; return }
    if (!key) { st.textContent = '请填写令牌'; st.className = 'fetch-status err'; return }

    st.textContent = '获取中…'
    st.className = 'fetch-status'
    box.innerHTML = ''

    try {
      var res = await fetch(base + '/models', {
        headers: { Authorization: 'Bearer ' + key }
      })
      if (!res.ok) {
        var t = await res.text().catch(function () { return '' })
        throw new Error('HTTP ' + res.status + (t ? '：' + t.slice(0, 120) : ''))
      }
      var data = await res.json()
      var rawList = data.data || data.models || []
      var list = rawList.map(function (m) {
        if (typeof m === 'string') return { id: m, thinking_effort: inferModelEfforts({ model: m }) }
        var eff = m.thinking_effort || m.reasoning_effort ||
          m.capabilities && (m.capabilities.thinking_effort || m.capabilities.reasoning_effort) ||
          m.metadata && (m.metadata.thinking_effort || m.metadata.reasoning_effort)
        if (!eff) {
          eff = inferModelEfforts({ model: m.id })
        }
        if (typeof eff === 'string') eff = [eff]
        return { id: m.id, thinking_effort: eff }
      })
      if (!list.length) throw new Error('该接口没有返回模型列表')

      // 编辑中的草稿：存在 pending，保存时提交
      state._pending = { name: name || base.replace(/^https?:\/\//, '').split('/')[0], baseURL: base, apiKey: key, fetched: list }

      st.textContent = '✓ 拿到 ' + list.length + ' 个模型，打勾选择要接入的：'
      st.className = 'fetch-status ok'
      renderModelChecks(list, [])
    } catch (e) {
      st.textContent = '✕ ' + (e && e.message ? e.message : String(e))
      st.className = 'fetch-status err'
      state._pending = null
    }
  }

  function addManualProviderModel() {
    var name = $('p-name').value.trim()
    var base = $('p-base').value.trim().replace(/\/+$/, '')
    var key = $('p-key').value.trim()
    var model = $('p-model-id').value.trim()
    var status = $('p-fetch-status')

    if (!base || !key || !model) {
      status.textContent = '请填写域名、令牌和模型 ID'
      status.className = 'fetch-status err'
      return
    }
    try {
      var parsedBase = new URL(base)
      if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') throw new Error()
    } catch (e) {
      status.textContent = '请输入有效的 HTTP 或 HTTPS Base URL'
      status.className = 'fetch-status err'
      return
    }

    var providerName = name || base.replace(/^https?:\/\//, '').split('/')[0]
    var modelInfo = { id: model, thinking_effort: inferModelEfforts({ model: model }) }
    var provider = {
      id: uid(),
      name: providerName,
      baseURL: base,
      apiKey: key,
      models: [modelInfo],
      fetched: [modelInfo]
    }
    state._pending = null
    state.providers.push(provider)
    state.active = { type: 'provider', pid: provider.id, model: model }
    saveAll()
    $('p-name').value = ''
    $('p-base').value = ''
    $('p-key').value = ''
    $('p-model-id').value = ''
    $('p-models').innerHTML = ''
    status.textContent = ''
    status.className = 'fetch-status'
    renderProviderList()
    renderModelSelect()
    initThinkingEffort()
    toast('已添加第三方模型并切换到 ' + model)
  }

  function renderModelChecks(list, checked) {
    var box = $('p-models')
    box.innerHTML = list
      .map(function (m) {
        var mid = typeof m === 'string' ? m : m.id
        var on = checked.indexOf(mid) >= 0 ? ' checked' : ''
        return (
          '<label class="model-check">' +
          '<input type="checkbox" value="' + esc(mid) + '"' + on + ' data-mcheck />' +
          '<span>' + esc(mid) + '</span>' +
          '</label>'
        )
      })
      .join('')
  }

  /** 保存设置：提交勾选的模型为提供商 */
  function saveSettingsForm() {
    var s = state.settings
    s.serverModel = $('s-model').value.trim()
    var t = parseFloat($('s-temp').value)
    s.temperature = isNaN(t) ? 0.7 : Math.max(0, Math.min(2, t))
    s.system = $('s-system').value
    // 保存思考强度
    var thinkingSlider = $('s-thinking')
    if (thinkingSlider) {
      var effortList = getModelThinkingEffort(state.active)
      var idx = parseInt(thinkingSlider.value, 10)
      s.thinkingEffort = effortList[idx] || effortList[0] || 'off'
    }

    // pending 提供商：收集勾选
    if (state._pending) {
      var checked = []
      $('p-models').querySelectorAll('[data-mcheck]').forEach(function (cb) {
        if (cb.checked) checked.push(cb.value)
      })
      if (!checked.length) {
        toast('至少勾选一个模型再保存')
        return
      }
      // 只保存被勾选的模型及其 thinking_effort 配置
      var checkedModels = state._pending.fetched.filter(function (m) {
        return checked.indexOf(m.id) >= 0
      })
      state._pending.models = checkedModels
      state.providers.push(Object.assign({ id: uid() }, state._pending))
      state._pending = null
      // 自动切到新提供商的第一个模型
      var np = state.providers[state.providers.length - 1]
      state.active = { type: 'provider', pid: np.id, model: np.models[0].id }
      toast('已添加提供商，已切换到 ' + np.models[0].id)
      // 清空表单
      $('p-name').value = ''
      $('p-base').value = ''
      $('p-key').value = ''
      $('p-models').innerHTML = ''
      $('p-fetch-status').textContent = ''
    }

    var nextGitHubToken = String($('s-github-token').value || '').trim()
    var githubTokenChanged = nextGitHubToken !== String(githubToken || '')
    githubToken = nextGitHubToken || null
    LS.set('githubToken', nextGitHubToken)
    if (githubTokenChanged) {
      githubUser = null
      githubRepos = []
      githubCodespaces = []
      githubUpdateAuthUI()
      if (nextGitHubToken) toast('GitHub Token 已保存在本机浏览器')
    }

    saveAll()
    applyTheme(s.theme)
    slideClose('settings-modal')
    renderProviderList()
    renderModelSelect()
    // 新接入/删除提供商都可能改变当前模型，刷新思考强度滑条
    initThinkingEffort()
  }

  /** 设置页分类切换（Win10 风格左侧导航 + 右侧内容区） */
  function switchSettingsCategory(cat) {
    var modal = $('settings-modal')
    if (!modal) return
    modal.querySelectorAll('.settings-nav-item').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-cat') === cat)
    })
    modal.querySelectorAll('.settings-pane').forEach(function (pane) {
      pane.hidden = pane.getAttribute('data-cat') !== cat
    })
  }

  function openSettings(cat) {
    var s = state.settings
    $('s-model').value = s.serverModel || ''
    $('s-temp').value = typeof s.temperature === 'number' ? s.temperature : 0.7
    $('s-system').value = s.system || ''
    $('s-github-token').value = LS.get('githubToken', '') || ''
    applyTheme(s.theme || 'system')
    state._pending = null
    $('p-models').innerHTML = ''
    $('p-fetch-status').textContent = ''
    $('p-model-id').value = ''
    renderProviderList()
    // 思考强度滑条已移入输入框上方，这里按已存等级回填位置
    initThinkingEffort()
    // onclick 直接绑定会把事件对象当第一个参数传入，只接受字符串分类名
    switchSettingsCategory(typeof cat === 'string' && cat ? cat : 'general')
    var sm = $('settings-modal')
    if (sm) sm.classList.remove('settings-detail')  // 打开时回到分类列表（移动端）
    slideOpen('settings-modal')
  }

  /* ---------------- 事件绑定 ---------------- */

  /* ---------------- 资料库面板 ---------------- */

  function fmtSize(n) {
    if (n < 1024) return n + ' B'
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
    return (n / 1024 / 1024).toFixed(1) + ' MB'
  }
  function fmtDate(t) {
    var d = new Date(t), now = new Date()
    var sameDay = d.toDateString() === now.toDateString()
    return sameDay
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : (d.getFullYear() === now.getFullYear()
        ? d.toLocaleDateString([], { month: 'numeric', day: 'numeric' })
        : d.toLocaleDateString())
  }
  var KIND_ICON = {
    code: svgIcon('code', 'lib-icon-svg'),
    markdown: svgIcon('file', 'lib-icon-svg'),
    text: svgIcon('text', 'lib-icon-svg')
  }

  function updateEntryCounts() {
    var lc = $('library-count'), pc = $('plugins-count')
    if (lc) lc.textContent = window.Library ? String(Library.count() || '') : ''
    if (pc) pc.textContent = window.Plugins ? String(Plugins.count() || '') : ''
  }

  var libFilter = ''
  function openLibrary() {
    slideOpen('library-modal')
    renderLibraryList()
  }
  function closeLibrary() { slideClose('library-modal') }

  function renderLibraryList() {
    var q = ($('lib-search').value || '').trim().toLowerCase()
    var kind = $('lib-filter').value
    var files = (window.Library ? Library.list() : []).filter(function (f) {
      if (kind && f.kind !== kind) return false
      if (q && f.name.toLowerCase().indexOf(q) < 0 && String(f.chatTitle || '').toLowerCase().indexOf(q) < 0) return false
      return true
    })
    var list = $('lib-list')
    if (!files.length) {
      list.innerHTML = '<div class="lib-empty">' + (window.Library && Library.count() ? '没有匹配的文件' : '还没有文件<br><small>AI 回复里的代码块会自动收集，也可以点消息上的「存文件」</small>') + '</div>'
      return
    }
    list.innerHTML = files.map(function (f) {
      return '<div class="lib-item" data-fid="' + f.id + '">' +
        '<span class="lib-ico">' + (KIND_ICON[f.kind] || KIND_ICON.text) + '</span>' +
        '<span class="lib-meta"><span class="lib-name">' + esc(f.name) + '</span>' +
        '<span class="lib-sub">' + esc(f.chatTitle || '手动') + ' · ' + fmtSize(f.size) + ' · ' + fmtDate(f.at) + (f.auto ? '' : ' · 手动') + '</span></span>' +
        '<button class="lib-dl" data-dl="' + f.id + '" title="下载文件" aria-label="下载">' + svgIcon('download') + '</button>' +
        '<button class="lib-more" data-fmore="' + f.id + '" title="更多" aria-label="更多操作">⋯</button>' +
        '</div>'
    }).join('')
    list.querySelectorAll('.lib-item').forEach(function (n) {
      n.onclick = function (e) {
        if (e.target.closest('[data-dl]') || e.target.closest('[data-fmore]')) return
        openFilePreview(n.getAttribute('data-fid'))
      }
    })
    list.querySelectorAll('[data-dl]').forEach(function (b) {
      b.onclick = function (e) {
        e.stopPropagation()
        if (Library.download(b.getAttribute('data-dl'))) toast('已开始下载')
      }
    })
    list.querySelectorAll('[data-fmore]').forEach(function (b) {
      b.onclick = function (e) {
        e.stopPropagation()
        var id = b.getAttribute('data-fmore')
        showCtxMenu(b, [
          { icon: 'download', label: '下载', fn: function () { Library.download(id) && toast('已开始下载') } },
          { icon: 'edit', label: '重命名', fn: function () {
              var f = Library.get(id)
              if (f) promptRename('重命名文件', f.name, function (v) { Library.rename(id, v); renderLibraryList() })
            } },
          { icon: 'trash', label: '删除', danger: true, fn: function () {
              ;(async () => { if (await confirmDialog('删除这个文件？')) { Library.remove(id); renderLibraryList(); updateEntryCounts() } })()
            } }
        ])
      }
    })
  }

  var previewId = null
  function openFilePreview(id) {
    var f = Library.get(id)
    if (!f) return
    previewId = id
    $('file-title').textContent = f.name
    var view = $('file-view')
    view.textContent = f.content
    slideOpen('file-modal')
    // Monaco 着色（就绪时）
    if (window.__monacoReady && window.monaco) {
      try {
        var lang = monacoLang(f.lang || (f.kind === 'markdown' ? 'markdown' : 'plaintext')) || 'plaintext'
        monaco.editor.colorize(f.content, lang, { theme: 'vs-dark', tabSize: 4 }).then(function (html) {
          if (previewId === id && $('file-modal').hidden !== true) view.innerHTML = html
        }, function () {})
      } catch (e) {}
    }
  }
  function closeFilePreview() { slideClose('file-modal'); previewId = null }

  /* ---------------- 插件面板 ---------------- */

  function openPlugins() {
    slideOpen('plugins-modal')
    renderPluginList()
  }
  function closePlugins() { slideClose('plugins-modal') }

  /* ---------------- GitHub / Codespaces ---------------- */

  var githubToken = LS.get('githubToken', '')
  var githubUser = null
  var githubRepos = []
  var githubCodespaces = []

  function githubSetStatus(text, isError) {
    var status = $('github-auth-status')
    status.textContent = text
    status.classList.toggle('is-error', !!isError)
  }

  function githubUpdateAuthUI() {
    var connected = !!githubToken && !!githubUser
    $('github-setup').hidden = connected
    $('github-dashboard').hidden = !connected
    $('github-open-settings').hidden = connected
    $('github-logout').hidden = !connected
    if (connected) githubSetStatus('已连接：' + githubUser.login)
    else githubSetStatus(githubToken ? 'Token 已保存，等待验证' : '尚未连接')
  }

  async function githubApi(path, options) {
    var headers = new Headers(options && options.headers ? options.headers : {})
    headers.set('Accept', 'application/vnd.github+json')
    headers.set('Authorization', 'Bearer ' + githubToken)
    headers.set('X-GitHub-Api-Version', '2022-11-28')
    var init = Object.assign({}, options || {}, { headers: headers })
    if (init.body && typeof init.body !== 'string') {
      headers.set('Content-Type', 'application/json')
      init.body = JSON.stringify(init.body)
    }
    var response = await githubFetch('https://api.github.com' + path, init)
    var text = await response.text()
    var data = null
    try { data = text ? JSON.parse(text) : null } catch (e) {}
    if (response.status === 401) {
      var rejectedToken = githubToken
      githubToken = null
      githubUser = null
      LS.set('githubToken', '')
      var tokenField = $('s-github-token')
      if (tokenField && String(tokenField.value || '').trim() === rejectedToken) tokenField.value = ''
      githubUpdateAuthUI()
    }
    if (!response.ok) {
      var error = new Error(data && data.message ? data.message : 'GitHub API 请求失败')
      error.status = response.status
      throw error
    }
    return data
  }

  function githubErrorText(error) {
    if (error && error.status === 403) return 'GitHub 拒绝了请求，请确认 gh 已包含 repo、codespace 和 read:user 权限，并检查账户资格。'
    if (error && error.status === 401) return '令牌无效或已过期，请重新从 GitHub CLI 复制令牌。'
    if (error && (error.name === 'TypeError' || /failed to fetch/i.test(error.message || ''))) {
      return '无法连接 GitHub，请检查网络及浏览器跨域限制。'
    }
    return error && error.message ? error.message : '无法连接 GitHub，请检查网络后重试。'
  }

  function githubEmpty(list, text) {
    var empty = document.createElement('div')
    empty.className = 'github-empty'
    empty.textContent = text
    list.appendChild(empty)
  }

  function renderGitHubRepos() {
    var list = $('github-repo-list')
    var query = String($('github-repo-search').value || '').trim().toLowerCase()
    var repos = githubRepos.filter(function (repo) {
      return !query || repo.full_name.toLowerCase().indexOf(query) >= 0 ||
        String(repo.description || '').toLowerCase().indexOf(query) >= 0
    })
    list.textContent = ''
    if (!repos.length) {
      githubEmpty(list, query ? '没有匹配的仓库。' : '未找到可访问的仓库。')
      return
    }
    repos.forEach(function (repo) {
      var item = document.createElement('article')
      item.className = 'github-repo-item'
      var head = document.createElement('div')
      head.className = 'github-repo-head'
      var link = document.createElement('a')
      link.href = repo.html_url
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.textContent = repo.full_name
      var visibility = document.createElement('span')
      visibility.className = 'github-visibility'
      visibility.textContent = repo.private ? 'Private' : 'Public'
      head.append(link, visibility)
      item.appendChild(head)
      var detail = [repo.description, repo.language, repo.default_branch].filter(Boolean).join(' · ')
      if (detail) {
        var description = document.createElement('p')
        description.textContent = detail
        item.appendChild(description)
      }
      list.appendChild(item)
    })
  }

  function renderGitHubRepoOptions() {
    var select = $('github-create-repo')
    var previous = select.value
    select.textContent = ''
    githubRepos.forEach(function (repo) {
      var option = document.createElement('option')
      option.value = repo.full_name
      option.textContent = repo.full_name
      select.appendChild(option)
    })
    if (githubRepos.some(function (repo) { return repo.full_name === previous })) select.value = previous
    $('github-create-codespace').disabled = !githubRepos.length
  }

  function githubActionButton(label, action, callback) {
    var button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.onclick = callback
    if (action === 'danger') button.classList.add('is-danger')
    return button
  }

  function renderGitHubCodespaces() {
    var list = $('github-codespace-list')
    list.textContent = ''
    if (!githubCodespaces.length) {
      githubEmpty(list, '没有可管理的 Codespace。')
      return
    }
    githubCodespaces.forEach(function (codespace) {
      var item = document.createElement('article')
      item.className = 'github-codespace-item'
      var head = document.createElement('div')
      head.className = 'github-codespace-head'
      var name = document.createElement('strong')
      name.textContent = codespace.display_name || codespace.name
      var status = document.createElement('span')
      status.className = 'github-state'
      status.textContent = codespace.state || 'Unknown'
      head.append(name, status)
      item.appendChild(head)
      var meta = document.createElement('div')
      meta.className = 'github-codespace-meta'
      meta.textContent = [codespace.repository && codespace.repository.full_name, codespace.machine && codespace.machine.display_name, codespace.last_used_at ? '最近使用 ' + new Date(codespace.last_used_at).toLocaleString() : ''].filter(Boolean).join(' · ')
      item.appendChild(meta)

      var actions = document.createElement('div')
      actions.className = 'github-codespace-actions'
      var nameArg = encodeURIComponent(codespace.name)
      if (codespace.state === 'Shutdown') {
        actions.appendChild(githubActionButton('启动', '', function () {
          runGitHubCodespaceAction(nameArg, 'start')
        }))
      } else if (codespace.state === 'Available') {
        actions.appendChild(githubActionButton('停止', '', function () {
          runGitHubCodespaceAction(nameArg, 'stop')
        }))
      }
      if (codespace.web_url) {
        var web = document.createElement('a')
        web.href = codespace.web_url
        web.target = '_blank'
        web.rel = 'noopener noreferrer'
        web.textContent = '打开网页'
        actions.appendChild(web)
      }
      actions.appendChild(githubActionButton('SSH 终端', '', function () {
        openCodespaceSshTerminal(codespace.name)
      }))
      actions.appendChild(githubActionButton('复制 SSH 命令', '', async function () {
        var copied = await copyText('gh codespace ssh -c ' + codespace.name)
        toast(copied ? '已复制 SSH 命令' : '复制失败，请检查浏览器剪贴板权限')
      }))
      actions.appendChild(githubActionButton('删除', 'danger', async function () {
        if (!(await confirmDialog('删除 Codespace「' + (codespace.display_name || codespace.name) + '」？此操作不可撤销。'))) return
        runGitHubCodespaceAction(nameArg, 'delete')
      }))
      item.appendChild(actions)
      list.appendChild(item)
    })
  }

  async function loadGitHubData() {
    if (!githubToken) return
    githubSetStatus('正在同步仓库与 Codespaces…')
    try {
      var results = await Promise.all([
        githubApi('/user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100'),
        githubApi('/user/codespaces?per_page=100')
      ])
      githubRepos = results[0] || []
      githubCodespaces = results[1] && results[1].codespaces || []
      renderGitHubRepos()
      renderGitHubRepoOptions()
      renderGitHubCodespaces()
      githubUpdateAuthUI()
    } catch (error) {
      githubSetStatus(githubErrorText(error), true)
      toast('GitHub 同步失败：' + githubErrorText(error))
    }
  }

  async function runGitHubCodespaceAction(name, action) {
    githubSetStatus(action === 'delete' ? '正在删除 Codespace…' : '正在' + (action === 'start' ? '启动' : '停止') + ' Codespace…')
    try {
      await githubApi('/user/codespaces/' + name + (action === 'delete' ? '' : '/' + action), {
        method: action === 'delete' ? 'DELETE' : 'POST'
      })
      toast(action === 'delete' ? 'Codespace 已删除' : 'Codespace 操作已提交')
      await loadGitHubData()
    } catch (error) {
      githubSetStatus(githubErrorText(error), true)
      toast('Codespace 操作失败：' + githubErrorText(error))
    }
  }

  /** GitHub 面板：打开 Codespace SSH 终端。
   *  流程：切工作模式 → 关 GitHub 面板 → 打开终端面板 → 通过 /api/codespace-ssh 中继真连，
   *  用 wasm SSH 栈在 Codespace 里执行首条欢迎命令；之后可在终端输入框继续
   *  输入 gh codespace ssh -c <名称> <命令> 执行更多命令（exec 模式） */
  async function openCodespaceSshTerminal(code) {
    var token = ''
    try { token = window.localStorage.getItem('githubToken') || '' } catch (e) {}
    if (!token) { toast('请先在 设置 → GitHub 登录 GitHub Token'); return }
    if (!window.MeilinSSH || !window.MeilinSSH.execCodespace) { toast('SSH 组件（ssh.js）未加载'); return }
    if (!window.Workspace) { toast('工作台组件（workspace.js）未加载'); return }
    if (currentMode() !== 'workbench') setMode('workbench')
    closeGitHub()
    applyTerminalPanel(true, true)
    try {
      var opened = window.Workspace.open()
      if (opened && opened.catch) opened.catch(function () {})
    } catch (e) {}
    // 等面板动画 + xterm fit 完成后执行首条命令（命令各段不能以 - 开头，会被参数解析丢弃）
    setTimeout(function () {
      var cmd = 'gh codespace ssh -c ' + code + ' echo [meilin] 已连接 ' + code + ' && whoami && pwd && ls'
      window.Workspace.exec(cmd).catch(function (e) {
        toast('Codespace SSH 失败：' + (e && e.message ? e.message : String(e)))
      })
    }, 450)
  }

  async function createGitHubCodespace() {
    var fullName = $('github-create-repo').value
    var repo = githubRepos.filter(function (item) { return item.full_name === fullName })[0]
    if (!repo) { toast('请先选择一个仓库'); return }
    var parts = fullName.split('/')
    var ref = String($('github-create-ref').value || '').trim() || repo.default_branch
    if (!ref) { toast('请为这个仓库指定 Codespace 分支'); return }
    var body = { ref: ref }
    githubSetStatus('正在创建 Codespace…')
    $('github-create-codespace').disabled = true
    try {
      await githubApi('/repos/' + encodeURIComponent(parts[0]) + '/' + encodeURIComponent(parts[1]) + '/codespaces', {
        method: 'POST',
        body: body
      })
      $('github-create-ref').value = ''
      toast('Codespace 创建请求已提交')
      await loadGitHubData()
    } catch (error) {
      githubSetStatus(githubErrorText(error), true)
      toast('创建 Codespace 失败：' + githubErrorText(error))
    } finally {
      $('github-create-codespace').disabled = !githubRepos.length
    }
  }

  function openGitHub() {
    githubUpdateAuthUI()
    slideOpen('github-modal')
    if (!githubToken) {
      githubSetStatus('请先在侧边栏「设置 → GitHub」填写 Token 并保存。')
      return
    }
    if (githubUser) {
      loadGitHubData()
      return
    }
    ensureGitHubUser().then(loadGitHubData).catch(function (error) {
      toast('GitHub 连接失败：' + githubErrorText(error))
    })
  }

  function closeGitHub() { slideClose('github-modal') }

  function logoutGitHub() {
    githubToken = null
    githubUser = null
    LS.set('githubToken', '')
    githubRepos = []
    githubCodespaces = []
    $('github-repo-list').textContent = ''
    $('github-codespace-list').textContent = ''
    $('github-create-repo').textContent = ''
    githubSetStatus('已退出登录')
    githubUpdateAuthUI()
  }

  async function ensureGitHubUser() {
    if (!githubToken) throw new Error('请先在侧边栏「设置 → GitHub」填写 Token 并保存。')
    if (githubUser) return githubUser
    githubSetStatus('正在验证 GitHub Token…')
    try {
      githubUser = await githubApi('/user')
      githubUpdateAuthUI()
      return githubUser
    } catch (error) {
      githubSetStatus(githubErrorText(error), true)
      throw new Error(githubErrorText(error))
    }
  }

  function validateCodespaceName(name) {
    var value = String(name || '').trim()
    if (!/^[A-Za-z0-9-]+$/.test(value)) throw new Error('无效的 Codespace 名称。')
    return value
  }

  async function workbenchListCodespaces(repoFilter) {
    await ensureGitHubUser()
    var result = await githubApi('/user/codespaces?per_page=100')
    return (result && result.codespaces || []).filter(function (codespace) {
      return !repoFilter || (codespace.repository && codespace.repository.full_name === repoFilter)
    })
  }

  async function workbenchCreateCodespace(fullName, ref) {
    await ensureGitHubUser()
    var match = String(fullName || '').trim().match(/^([^/\s]+)\/([^/\s]+)$/)
    if (!match) throw new Error('仓库格式应为 owner/repository。')
    var owner = match[1]
    var repoName = match[2]
    var repo = githubRepos.filter(function (item) { return item.full_name.toLowerCase() === (owner + '/' + repoName).toLowerCase() })[0]
    if (!repo) repo = await githubApi('/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repoName))
    var branch = String(ref || '').trim() || repo.default_branch
    if (!branch) throw new Error('仓库没有默认分支，请使用 -b 指定分支。')
    var codespace = await githubApi('/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repoName) + '/codespaces', {
      method: 'POST',
      body: { ref: branch }
    })
    if (!$('github-modal').hidden) await loadGitHubData()
    return codespace
  }

  async function workbenchCodespaceAction(name, action) {
    await ensureGitHubUser()
    var codespaceName = validateCodespaceName(name)
    if (action === 'delete' && !(await confirmDialog('删除 Codespace「' + codespaceName + '」？此操作不可撤销。'))) {
      return { cancelled: true, name: codespaceName }
    }
    var data = await githubApi('/user/codespaces/' + encodeURIComponent(codespaceName) +
      (action === 'delete' ? '' : '/' + action), {
        method: action === 'delete' ? 'DELETE' : 'POST'
      })
    if (!$('github-modal').hidden) await loadGitHubData()
    return { name: codespaceName, state: data && data.state }
  }

  async function workbenchCopyCodespaceSsh(name) {
    var codespaceName = validateCodespaceName(name)
    var command = 'gh codespace ssh -c ' + codespaceName
    var copied = await copyText(command)
    return '浏览器工作台无法建立本机 SSH 连接；' +
      (copied ? '命令已复制' : '请手动复制此命令') + '并在本机终端运行：\n' + command
  }

  window.MeilinGitHub = {
    listCodespaces: workbenchListCodespaces,
    createCodespace: workbenchCreateCodespace,
    startCodespace: function (name) { return workbenchCodespaceAction(name, 'start') },
    stopCodespace: function (name) { return workbenchCodespaceAction(name, 'stop') },
    deleteCodespace: function (name) { return workbenchCodespaceAction(name, 'delete') },
    copyCodespaceSsh: workbenchCopyCodespaceSsh
  }

  function renderPluginList() {
    var list = $('plugin-list')
    var items = window.Plugins ? Plugins.list() : []
    if (!items.length) {
      list.innerHTML = '<div class="lib-empty">还没有插件<br><small>粘贴插件代码安装，体验扩展能力</small></div>'
      return
    }
    list.innerHTML = items.map(function (p) {
      var isSys = (window.Plugins && Plugins.isSystem) ? Plugins.isSystem(p.id) : !!p.system
      var controls = isSys
        ? '<span class="lib-sys-lock" title="系统插件：强制启用，不可停用或卸载" aria-label="系统插件，已强制启用">' + svgIcon('lock', 'lib-icon-svg') + '</span>'
        : '<label class="switch" title="' + (p.enabled ? '停用' : '启用') + '"><input type="checkbox" data-ptoggle="' + p.id + '"' + (p.enabled ? ' checked' : '') + '><span class="sw-track"></span></label>'
      return '<div class="lib-item plug' + (isSys ? ' is-system' : '') + '" data-pid="' + p.id + '">' +
        '<span class="lib-ico">' + svgIcon(p.enabled ? 'puzzle' : 'pause', 'lib-icon-svg') + '</span>' +
        '<span class="lib-meta"><span class="lib-name">' + esc(p.name) + (isSys ? ' <span class="lib-sys-badge">系统</span>' : '') + '</span>' +
        '<span class="lib-sub">' + esc(p.desc || '无描述') + '</span></span>' +
        controls +
        (isSys ? '' : '<button class="lib-more" data-pmore="' + p.id + '" title="更多" aria-label="更多操作">⋯</button>') +
        '</div>'
    }).join('')
    list.querySelectorAll('[data-ptoggle]').forEach(function (cb) {
      cb.onchange = function () {
        Plugins.setEnabled(cb.getAttribute('data-ptoggle'), cb.checked)
        renderPluginList(); updateEntryCounts()
      }
    })
    list.querySelectorAll('[data-pmore]').forEach(function (b) {
      b.onclick = function (e) {
        e.stopPropagation()
        var id = b.getAttribute('data-pmore')
        var p = Plugins.list().filter(function (x) { return x.id === id })[0]
        var isSys = (window.Plugins && Plugins.isSystem) ? Plugins.isSystem(id) : !!(p && p.system)
        if (isSys) return
        showCtxMenu(b, [
          { icon: 'trash', label: '卸载', danger: true, fn: function () {
              ;(async () => { if (await confirmDialog('卸载这个插件？')) { Plugins.uninstall(id); renderPluginList(); updateEntryCounts(); renderMessages() } })()
            } }
        ])
      }
    })
  }

  function installPluginFromInput() {
    var ta = $('plugin-code')
    var code = ta.value || ''
    if (!code.trim()) { toast('先粘贴插件代码或选择 .js 文件'); return }
    var r = Plugins.install(code, {})
    if (r.ok) {
      ta.value = ''
      toast('插件已安装并启用')
      renderPluginList(); updateEntryCounts(); renderMessages()
    } else {
      toast('安装失败：' + r.error)
    }
  }

  /* 插件注入的 composer 按钮：渲染进输入卡片底行 */
  function refreshComposer() {
    var row = document.querySelector('.composer-row')
    if (!row) return
    row.querySelectorAll('.plug-composer-btn').forEach(function (n) { n.remove() })
    if (!window.Plugins) return
    Plugins.getComposerButtons().forEach(function (b) {
      var btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'composer-btn plug-composer-btn'
      btn.textContent = b.label
      btn.title = b.title || ''
      btn.onclick = function () { try { b.onClick && b.onClick() } catch (e) { toast('插件出错：' + e.message) } }
      row.insertBefore(btn, $('btn-action'))
    })
  }

  /* 宿主桥：插件模块通过 window.MeilinHost 复用主界面能力 */
  window.MeilinHost = {
    toast: toast,
    refreshComposer: refreshComposer,
    refreshMessages: function () { renderMessages() }
  }

  function bind() {
    // 思考链展开/折叠：用事件委托绑定在 messages 上，
    // 流式期间每个 delta 都会重建思考块，逐块绑定 onclick 会失效
    messagesEl.addEventListener('click', function (e) {
      var btn = e.target.closest && e.target.closest('.thinking-toggle-btn')
      if (btn && btn.closest('.thinking-block') && !btn.closest('.tool-call-block')) {
        e.stopPropagation()
        window.toggleThinking(btn)
        return
      }
      var header = e.target.closest && e.target.closest('.thinking-header')
      if (header && header.closest('.thinking-block') && !header.closest('.tool-call-block')) window.toggleThinking(header)
    })
    messagesEl.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return
      var header = e.target.closest && e.target.closest('.thinking-header')
      if (!header || !header.closest('.thinking-block') || header.closest('.tool-call-block')) return
      e.preventDefault()
      window.toggleThinking(header)
    })

    // 顶栏标题：点击重命名当前对话
    var titleBtn = $('chat-title-btn')
    if (titleBtn) {
      titleBtn.onclick = function () {
        if (currentMode() === 'workbench') return
        var c = activeChat()
        if (!c) return
        promptRename('重命名对话', c.title, function (v) {
          c.title = v; c.at = Date.now(); saveAll(); renderSidebar(); renderMessages()
        })
      }
    }
    // 资料库
    $('library-btn').onclick = openLibrary
    $('library-close').onclick = closeLibrary
    $('library-modal').querySelector('.modal-mask').onclick = closeLibrary
    $('lib-search').addEventListener('input', renderLibraryList)
    $('lib-filter').addEventListener('change', renderLibraryList)
    // 文件预览
    $('file-close').onclick = closeFilePreview
    $('file-modal').querySelector('.modal-mask').onclick = closeFilePreview
    $('file-download').onclick = function () { if (previewId) Library.download(previewId) && toast('已开始下载') }
    $('file-copy').onclick = function () {
      var f = previewId && Library.get(previewId)
      if (f) { copyText(f.content); toast('已复制') }
    }
    $('file-rename').onclick = function () {
      var f = previewId && Library.get(previewId)
      if (f) promptRename('重命名文件', f.name, function (v) {
        Library.rename(f.id, v); closeFilePreview(); renderLibraryList()
      })
    }
    $('file-delete').onclick = function () {
      var f = previewId && Library.get(previewId)
      if (!f) return
      ;(async () => {
        if (await confirmDialog('删除这个文件？')) {
          Library.remove(f.id); closeFilePreview(); renderLibraryList(); updateEntryCounts()
        }
      })()
    }
    // 插件
    $('plugins-btn').onclick = openPlugins
    $('plugins-close').onclick = closePlugins
    $('plugins-modal').querySelector('.modal-mask').onclick = closePlugins
    $('plugin-install').onclick = installPluginFromInput
    // GitHub / Codespaces
    $('github-btn').onclick = openGitHub
    $('github-close').onclick = closeGitHub
    $('github-modal').querySelector('.modal-mask').onclick = closeGitHub
    $('github-open-settings').onclick = function () {
      slideClose('github-modal').then(function (closed) {
        if (closed) openSettings('github')
      })
    }
    $('github-logout').onclick = logoutGitHub
    $('github-repo-search').addEventListener('input', renderGitHubRepos)
    $('github-create-codespace').onclick = createGitHubCodespace
    $('plugin-file-btn').onclick = function () { $('plugin-file').click() }
    $('plugin-file').addEventListener('change', function () {
      var f = this.files && this.files[0]
      if (!f) return
      var reader = new FileReader()
      reader.onload = function () { $('plugin-code').value = String(reader.result || '') }
      reader.readAsText(f)
      this.value = ''
    })
    updateEntryCounts()

    document.querySelectorAll('.theme-option').forEach(function (b) {
      b.onclick = function () {
        applyTheme(b.getAttribute('data-theme'))
        saveAll()
      }
    })
    $('new-chat-icon').onclick = function () { newChat(true); closeSidebarMobile() }
    $('new-chat').onclick = function () { newChat(true); closeSidebarMobile() }
    $('quick-new-chat').onclick = function () { newChat(true) }
    $('collapse-btn').onclick = closeSidebarMobile
    $('open-sidebar').onclick = openSidebarMobile
    $('sidebar-backdrop').onclick = closeSidebarMobile
    $('chat-search').addEventListener('input', renderSidebar)
    $('attach-btn').onclick = function () { $('attachment-input').click() }
    $('attachment-input').addEventListener('change', attachTextFile)
    $('theme-toggle').onclick = function () {
      var isDark = state.settings.theme === 'dark' ||
        (state.settings.theme !== 'light' && isSystemDark())
      applyTheme(isDark ? 'light' : 'dark')
      saveAll()
    }
    $('settings-btn').onclick = openSettings
    $('settings-close').onclick = function () { slideClose('settings-modal') }
    $('s-save').onclick = saveSettingsForm
    $('s-clear').onclick = function () {
      ;(async () => {
        if (await confirmDialog('清空全部对话？此操作不可恢复。')) {
          state.chats = []
          state.activeId = null
          newChat(true)
          slideClose('settings-modal')
        }
      })()
    }
    $('p-fetch').onclick = fetchProviderModels
    $('p-add-manual').onclick = addManualProviderModel

    // 思考强度滑动条变化事件
    var thinkingSlider = $('s-thinking')
    if (thinkingSlider) {
      thinkingSlider.addEventListener('input', function () {
        var effortList = getModelThinkingEffort(state.active)
        var idx = parseInt(this.value, 10)
        var effort = effortList[idx] || effortList[0] || 'off'
        if (state.settings.thinkingEffort !== effort) {
          var effortLabel = $('s-thinking-label')
          effortLabel.classList.remove('is-changing')
          void effortLabel.offsetWidth
          effortLabel.classList.add('is-changing')
          clearTimeout(effortAnimationTimer)
          effortAnimationTimer = setTimeout(function () { effortLabel.classList.remove('is-changing') }, 260)
        }
        state.settings.thinkingEffort = effort
        saveAll()
        $('s-thinking-label').textContent = EFFORT_LABELS[effort] || effort
        syncEffortChip()
        renderEffortSlider()
      })
    }

    // 模型选择器：点开/收起统一菜单
    var effortChip = $('effort-chip')
    if (effortChip) {
      effortChip.onclick = function (e) {
        e.stopPropagation()
        var pop = $('effort-popover')
        if (!pop) return
        if (pop.hidden || pop.classList.contains('is-closing')) openEffortPopover()
        else closeEffortPopover()
      }
    }
    $('model-options-list').addEventListener('click', function (e) {
      var option = e.target.closest && e.target.closest('[data-model-value]')
      if (!option) return
      var select = $('model-select')
      select.value = option.getAttribute('data-model-value')
      select.dispatchEvent(new Event('change', { bubbles: true }))
      closeEffortPopover()
    })
    $('effort-ticks').addEventListener('click', function (e) {
      var option = e.target.closest && e.target.closest('[data-effort-index]')
      if (!option) return
      thinkingSlider.value = option.getAttribute('data-effort-index')
      thinkingSlider.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // 点空白处收起弹层
    document.addEventListener('click', function (e) {
      var pop = $('effort-popover')
      if (!pop || pop.hidden) return
      var box = $('effort-chip')
      if (e.target.closest && (e.target.closest('#effort-popover') || e.target.closest('#effort-chip'))) return
      closeEffortPopover()
    })
    // 键盘 Escape 已由全局 Escape 处理，这里补弹层优先收起
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return
      var pop = $('effort-popover')
      if (!pop || pop.hidden) return
      closeEffortPopover()
    })

    var modeBtn = $('mode-chip')
    if (modeBtn) {
      modeBtn.onclick = function (e) {
        e.stopPropagation()
        var cur = currentMode()
        showCtxMenu(modeBtn, [
          { icon: 'chat', label: '聊天模式' + (cur === 'chat' ? '（当前）' : ''), fn: function () { setMode('chat') } },
          { icon: 'terminal', label: '工作模式' + (cur === 'workbench' ? '（当前）' : ''), fn: function () { setMode('workbench') } }
        ])
      }
    }
    // 终端入口：右上角圆形按钮 / 面板关闭按钮 / 遮罩
    var terminalBtn = $('terminal-btn')
    if (terminalBtn) {
      terminalBtn.onclick = function () {
        // 右上角按钮：打开/关闭终端面板（不切换模式）
        var panel = $('terminal-panel')
        if (!panel) return
        if (panel.hidden) {
          applyTerminalPanel(true, true)
          applyTerminalOrb(currentMode() === 'workbench', false)
        } else {
          applyTerminalPanel(false, true)
          applyTerminalOrb(currentMode() === 'workbench', false)
        }
      }
    }
    var terminalClose = $('terminal-close')
    if (terminalClose) terminalClose.onclick = function () {
      applyTerminalPanel(false, true)
      applyTerminalOrb(currentMode() === 'workbench', false)
    }
    var terminalPanelEl = $('terminal-panel')
    if (terminalPanelEl) {
      var terminalMask = terminalPanelEl.querySelector('.modal-mask')
      if (terminalMask) terminalMask.onclick = function () {
        applyTerminalPanel(false, true)
        applyTerminalOrb(currentMode() === 'workbench', false)
      }
    }
    var terminalFormEl = $('terminal-form')
    var terminalInputEl = $('terminal-input')
    if (terminalFormEl) {
      terminalFormEl.onsubmit = function (e) {
        e.preventDefault()
        runWorkbenchCommand(terminalInputEl ? terminalInputEl.value : '')
      }
    }
    if (terminalInputEl) {
      terminalInputEl.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          if (window.Workspace && window.Workspace.historyKey(e.key)) e.preventDefault()
        }
      })
    }
    $('btn-action').onclick = function () {
      if (state.streaming) {
        if (state.ctrl) state.ctrl.abort()
      } else {
        send()
      }
    }
    inputEl.addEventListener('input', autoGrow)
    inputEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        send()
      }
    })

    $('model-select').onchange = function () {
      var v = $('model-select').value
      if (v.indexOf('nim:') === 0) {
        state.active = { type: 'nim', model: v.slice(4) }
      } else if (v.indexOf('server:') === 0) {
        state.active = { type: 'server', model: v.slice(7) }
      } else {
        var i = v.indexOf(':')
        state.active = { type: 'provider', pid: v.slice(0, i), model: v.slice(i + 1) }
      }
      saveAll()
      // 根据新模型更新思考强度滑动条
      var effortList = getModelThinkingEffort(state.active)
      updateThinkingEffortUI(effortList)
      renderModelPickerOptions()
    }

    $('settings-modal').querySelector('.modal-mask').onclick = function () { slideClose('settings-modal') }
    // 信息弹窗关闭事件
    var infoModal = $('info-modal')
    if (infoModal) {
      $('info-close').onclick = closeMessageInfo
      infoModal.querySelector('.modal-mask').onclick = closeMessageInfo
    }
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return
      if (!$('ctx-menu').hidden) { hideCtxMenu(); return }
      if (!$('file-modal').hidden) { closeFilePreview(); return }
      if (!$('library-modal').hidden) { closeLibrary(); return }
      if (!$('plugins-modal').hidden) { closePlugins(); return }
      if (!$('github-modal').hidden) { closeGitHub(); return }
      if (!$('rename-modal').hidden) { $('rename-modal').hidden = true; return }
      if (!$('info-modal').hidden) {
        closeMessageInfo()
      } else if (!$('settings-modal').hidden) {
        slideClose('settings-modal')
        $('settings-btn').focus()
      } else {
        closeSidebarMobile()
      }
    })
  }

  /* ---------------- 启动 ---------------- */

  /** 把滑条/气泡按已存的 thinkingEffort 回填（滑条从设置搬进输入框后，启动时也要回填） */
  function initThinkingEffort() {
    var effortList = getModelThinkingEffort(state.active)
    updateThinkingEffortUI(effortList)
  }

  function boot() {
    try {
      applyTheme(state.settings.theme || 'system')
      bind()
      if (!state.chats.length) newChat(true)
      else {
        // 恢复上次浏览的会话；无效则回落到第一个
        var savedId = LS.get('activeChatId', null)
        state.activeId = (savedId && state.chats.some(function (c) { return c.id === savedId })) ? savedId : state.chats[0].id
      }
      renderSidebar()
      renderMessages()
      initThinkingEffort()
      // 插件运行时（沙箱装载 + 示例插件）
      if (window.Plugins) {
        try { Plugins.ensureExample(); Plugins.boot() } catch (e) { console.warn('plugins boot', e) }
      }
      updateEntryCounts()
      // 资料库自动收集开关
      var libAuto = $('s-libauto')
      if (libAuto) {
        libAuto.checked = state.settings.libraryAuto !== false
        libAuto.onchange = function () {
          state.settings.libraryAuto = libAuto.checked
          saveAll()
        }
      }
      // 联网搜索开关（设置面板，带滑块动画；默认开启）
      if (typeof state.settings.webSearch !== 'boolean') state.settings.webSearch = true
      var wsCheck = $('s-websearch')
      if (wsCheck) {
        wsCheck.checked = state.settings.webSearch !== false
        wsCheck.onchange = function () {
          state.settings.webSearch = wsCheck.checked
          saveAll()
        }
      }
      // 富媒体回复开关（默认开启）
      if (typeof state.settings.richMedia !== 'boolean') state.settings.richMedia = true
      var rmCheck = $('s-richmedia')
      if (rmCheck) {
        rmCheck.checked = state.settings.richMedia !== false
        rmCheck.onchange = function () {
          state.settings.richMedia = rmCheck.checked
          saveAll()
        }
      }
      // 设置页分类导航（Win10 风格；移动端点击分类后全屏覆盖显示内容）
      var smodal = $('settings-modal')
      var snavItems = smodal ? smodal.querySelectorAll('.settings-nav-item') : []
      snavItems.forEach(function (btn) {
        btn.onclick = function () {
          switchSettingsCategory(btn.getAttribute('data-cat'))
          smodal.classList.add('settings-detail')  // 移动端进入全屏详情页（桌面端该类无视觉效果）
        }
      })
      var sback = $('settings-back')
      if (sback) {
        sback.onclick = function () {
          if (smodal) smodal.classList.remove('settings-detail')
        }
      }
      applyMode()
    } catch (e) {
      console.error('Meilin 启动失败', e)
      return
    }
    Promise.all([refreshServerStatus(), refreshFreeModels()]).then(function () {
      if (!state.active || (!state.active.model && state.active.type === 'server')) {
        state.active = { type: 'server', model: state.settings.serverModel || state.serverConfig.model || '' }
      }
      renderModelSelect()
      // 模型列表加载完，档位可能变化，再回填一次
      initThinkingEffort()
    }).catch(function (e) {
      console.error('Meilin 服务初始化失败', e)
    })
    focusInputIfDesktop()  // 触屏上页面加载不自动弹软键盘
  }

  boot()
  // KaTeX 为 defer 加载，首屏 boot 时可能未就绪：load 后补渲染一次
  window.addEventListener('load', function () { renderMath(messagesEl) })
})()
