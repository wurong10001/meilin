/* chatbot-web 前端
 *
 * 两种模式：
 *   server  —— 走服务器 /api/chat，Key 在 CF Worker 环境变量里（默认，最安全）
 *   custom  —— 用户自己在设置里填 OpenAI 兼容接口，浏览器直连
 *
 * 前端代码里没有任何服务端 Key。
 */
(function () {
  'use strict'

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
      mode: 'server',
      model: '',
      customBase: '',
      customKey: '',
      customModel: '',
      temperature: 0.7,
      system: ''
    }),
    streaming: false,
    ctrl: null,
    serverConfig: { model: '', hasKey: false }
  }

  var $ = function (id) { return document.getElementById(id) }
  var messagesEl = $('messages')
  var inputEl = $('input')

  function uid() {
    return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  }

  function toast(msg) {
    var t = $('toast')
    t.textContent = msg
    t.classList.add('show')
    clearTimeout(toast._t)
    toast._t = setTimeout(function () { t.classList.remove('show') }, 2200)
  }

  /* ---------------- 会话管理 ---------------- */

  function saveChats() { LS.set('chats', state.chats) }
  function saveSettings() { LS.set('settings', state.settings) }

  function activeChat() {
    return state.chats.filter(function (c) { return c.id === state.activeId })[0] || null
  }

  function newChat(switchTo) {
    var c = { id: uid(), title: '新对话', messages: [], at: Date.now() }
    state.chats.unshift(c)
    state.activeId = c.id
    saveChats()
    renderSidebar()
    renderMessages()
    inputEl.focus()
    return c
  }

  function deleteChat(id) {
    state.chats = state.chats.filter(function (c) { return c.id !== id })
    if (state.activeId === id) state.activeId = state.chats[0] ? state.chats[0].id : null
    if (!state.chats.length) newChat(true)
    saveChats()
    renderSidebar()
    renderMessages()
  }

  /* ---------------- 侧边栏 ---------------- */

  function renderSidebar() {
    var list = $('chat-list')
    if (!state.chats.length) {
      list.innerHTML = '<div class="chat-empty">暂无对话</div>'
      return
    }
    list.innerHTML = state.chats
      .map(function (c) {
        return (
          '<div class="chat-item' + (c.id === state.activeId ? ' active' : '') + '" data-id="' + c.id + '">' +
          '<span class="t">' + esc(c.title) + '</span>' +
          '<button class="del" data-del="' + c.id + '" title="删除">✕</button>' +
          '</div>'
        )
      })
      .join('')
    list.querySelectorAll('.chat-item').forEach(function (n) {
      n.onclick = function (e) {
        if (e.target.getAttribute('data-del')) return
        state.activeId = n.getAttribute('data-id')
        saveChats()
        renderSidebar()
        renderMessages()
        closeSidebarMobile()
      }
    })
    list.querySelectorAll('[data-del]').forEach(function (b) {
      b.onclick = function (e) {
        e.stopPropagation()
        if (confirm('删除这个对话？')) deleteChat(b.getAttribute('data-del'))
      }
    })
  }

  function closeSidebarMobile() {
    if (window.innerWidth <= 820) $('sidebar').classList.remove('open')
  }

  /* ---------------- 消息渲染 ---------------- */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }

  function md(text) {
    try { return window.MD.render(text) } catch (e) { return '<pre>' + esc(text) + '</pre>' }
  }

  function avatarHtml(role) {
    if (role === 'user') return '<div class="avatar">我</div>'
    return '<div class="avatar">AI</div>'
  }

  function renderMessages() {
    var c = activeChat()
    if (!c || !c.messages.length) {
      messagesEl.innerHTML =
        '<div class="empty"><h1>有什么可以帮你？</h1>' +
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
      html +=
        '<div class="msg ' + m.role + '" data-mid="' + i + '">' +
        avatarHtml(m.role) +
        '<div class="body"><div class="role">' + (m.role === 'user' ? '我' : 'Chatbot') + '</div>' +
        '<div class="content">' + (m.role === 'user' ? esc(m.content) : md(m.content)) + '</div>'
      if (m.role === 'assistant' && !state.streaming && i === c.messages.length - 1) {
        html += '<div class="msg-actions"><button data-regen="1">重新生成</button><button data-copymsg="' + i + '">复制</button></div>'
      }
      html += '</div></div>'
    })
    html += '</div>'
    messagesEl.innerHTML = html
    bindMessageActions()
    scrollToBottom()
  }

  function bindMessageActions() {
    messagesEl.querySelectorAll('[data-regen]').forEach(function (b) {
      b.onclick = function () {
        var c = activeChat()
        if (!c || state.streaming) return
        c.messages.pop() // 删掉上一条 AI 回复
        var lastUser = c.messages[c.messages.length - 1]
        saveChats()
        renderMessages()
        if (lastUser && lastUser.role === 'user') streamReply(c)
      }
    })
    messagesEl.querySelectorAll('[data-copymsg]').forEach(function (b) {
      b.onclick = function () {
        var c = activeChat()
        var m = c.messages[+b.getAttribute('data-copymsg')]
        if (!m) return
        copyText(m.content)
        b.textContent = '已复制'
        setTimeout(function () { b.textContent = '复制' }, 1200)
      }
    })
    // 代码块复制按钮
    messagesEl.querySelectorAll('.code-head .copy').forEach(function (b) {
      b.onclick = function () {
        var code = b.closest('.code-wrap').querySelector('code')
        copyText(code ? code.textContent : '')
        b.textContent = '已复制'
        setTimeout(function () { b.textContent = '复制' }, 1200)
      }
    })
  }

  function copyText(t) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).catch(function () {})
      return
    }
    var ta = document.createElement('textarea')
    ta.value = t
    document.body.appendChild(ta)
    ta.select()
    try { document.execCommand('copy') } catch (e) {}
    document.body.removeChild(ta)
  }

  function scrollToBottom() {
    requestAnimationFrame(function () {
      messagesEl.scrollTop = messagesEl.scrollHeight
    })
  }

  function autoGrow() {
    inputEl.style.height = 'auto'
    inputEl.style.height = Math.min(inputEl.scrollHeight, 200) + 'px'
  }

  /* ---------------- 对话请求 ---------------- */

  function buildMessages(chat) {
    var arr = []
    if (state.settings.system && state.settings.system.trim()) {
      arr.push({ role: 'system', content: state.settings.system.trim() })
    }
    chat.messages.forEach(function (m) {
      arr.push({ role: m.role, content: m.content })
    })
    return arr
  }

  /** 服务器模式：POST /api/chat（SSE）；自定义模式：直连第三方 */
  function requestChat(messages, onDelta, signal) {
    var settings = state.settings
    if (settings.mode === 'custom') {
      var base = (settings.customBase || '').trim().replace(/\/+$/, '')
      if (!base) return Promise.reject(new Error('请先在设置里填写接口地址'))
      if (!settings.customKey) return Promise.reject(new Error('请先在设置里填写令牌'))
      return fetchSSE(base + '/chat/completions', {
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + settings.customKey
        },
        body: JSON.stringify({
          model: settings.customModel || 'gpt-4o-mini',
          messages: messages,
          temperature: typeof settings.temperature === 'number' ? settings.temperature : 0.7,
          stream: true
        })
      }, onDelta, signal)
    }
    return fetchSSE('/api/chat', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: settings.model || undefined,
        messages: messages,
        temperature: typeof settings.temperature === 'number' ? settings.temperature : 0.7
      })
    }, onDelta, signal)
  }

  /** 发流式请求，逐块回调 onDelta(text)；返回完整文本的 Promise */
  function fetchSSE(url, init, onDelta, signal) {
    return fetch(url, Object.assign({ method: 'POST' }, init, { signal: signal })).then(function (res) {
      if (!res.ok || !res.body) {
        return res.text().then(function (t) {
          var msg = t
          try { msg = JSON.parse(t).error.message } catch (e) {}
          throw new Error('HTTP ' + res.status + '：' + String(msg).slice(0, 200))
        })
      }
      var reader = res.body.getReader()
      var dec = new TextDecoder()
      var buf = ''
      var full = ''

      function pump() {
        return reader.read().then(function (r) {
          if (r.done) return full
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
                var delta = chunk.choices && chunk.choices[0] && (chunk.choices[0].delta || chunk.choices[0].message)
                if (delta && delta.content) {
                  full += delta.content
                  onDelta(delta.content)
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
    if (!text || state.streaming) return
    var c = activeChat()
    if (!c) c = newChat(true)
    c.messages.push({ role: 'user', content: text })
    if (c.title === '新对话') c.title = text.slice(0, 26) + (text.length > 26 ? '…' : '')
    c.at = Date.now()
    saveChats()
    inputEl.value = ''
    autoGrow()
    renderSidebar()
    renderMessages()
    streamReply(c)
  }

  function streamReply(c) {
    state.streaming = true
    state.ctrl = new AbortController()
    setBusy(true)

    // 插入一个空的 AI 消息，流式追加
    var msg = { role: 'assistant', content: '' }
    c.messages.push(msg)
    var node = renderStreamingShell(c, msg)
    var typingShown = false

    requestChat(
      buildMessages(c),
      function (delta) {
        if (!typingShown) {
          typingShown = true
          var tp = node.querySelector('.typing')
          if (tp) tp.remove()
        }
        msg.content += delta
        updateStreamingNode(node, msg)
      },
      state.ctrl.signal
    )
      .then(function (full) {
        if (!msg.content) msg.content = full || '（空回复）'
      })
      .catch(function (e) {
        if (e && e.name === 'AbortError') {
          if (!msg.content) msg.content = '（已停止）'
        } else {
          msg.content = '⚠ ' + (e && e.message ? e.message : String(e))
        }
      })
      .finally(function () {
        state.streaming = false
        state.ctrl = null
        setBusy(false)
        saveChats()
        renderMessages() // 重新渲染出操作按钮
      })
  }

  function renderStreamingShell(c, msg) {
    var inner = messagesEl.querySelector('.messages-inner')
    if (!inner) {
      renderMessages()
      inner = messagesEl.querySelector('.messages-inner')
    }
    var div = document.createElement('div')
    div.className = 'msg assistant streaming'
    div.innerHTML =
      avatarHtml('assistant') +
      '<div class="body"><div class="role">Chatbot</div>' +
      '<div class="content"><div class="typing"><i></i><i></i><i></i></div></div></div>'
    inner.appendChild(div)
    scrollToBottom()
    return div
  }

  function updateStreamingNode(node, msg) {
    var content = node.querySelector('.content')
    // 流式时直接用文本，结束后再走 markdown
    content.textContent = msg.content
    scrollToBottom()
  }

  function setBusy(b) {
    $('send').hidden = b
    $('stop').hidden = !b
  }

  /* ---------------- 设置 ---------------- */

  function openSettings() {
    var s = state.settings
    $('s-model').value = s.model || state.serverConfig.model || ''
    $('s-temp').value = typeof s.temperature === 'number' ? s.temperature : 0.7
    $('s-system').value = s.system || ''
    $('s-base').value = s.customBase || ''
    $('s-key').value = s.customKey || ''
    $('s-cmodel').value = s.customModel || ''
    switchMode(s.mode === 'custom' ? 'custom' : 'server')
    $('settings-modal').hidden = false
  }

  function switchMode(mode) {
    state.settings.mode = mode
    $('mode-server').classList.toggle('on', mode === 'server')
    $('mode-custom').classList.toggle('on', mode === 'custom')
    $('panel-server').hidden = mode !== 'server'
    $('panel-custom').hidden = mode !== 'custom'
  }

  function saveSettingsForm() {
    var s = state.settings
    s.model = $('s-model').value.trim()
    var t = parseFloat($('s-temp').value)
    s.temperature = isNaN(t) ? 0.7 : Math.max(0, Math.min(2, t))
    s.system = $('s-system').value
    s.customBase = $('s-base').value.trim()
    s.customKey = $('s-key').value.trim()
    s.customModel = $('s-cmodel').value.trim()
    saveSettings()
    $('settings-modal').hidden = true
    refreshModelSelect()
    toast('设置已保存')
  }

  /* ---------------- 顶栏模型选择 ---------------- */

  async function refreshModelSelect() {
    var sel = $('model-select')
    sel.innerHTML = '<option value="">加载中…</option>'
    var settings = state.settings
    var list = []

    if (settings.mode === 'custom') {
      // 自定义模式：直连拉模型列表
      if (settings.customBase && settings.customKey) {
        try {
          var res = await fetch(settings.customBase.replace(/\/+$/, '') + '/models', {
            headers: { Authorization: 'Bearer ' + settings.customKey }
          })
          var data = await res.json()
          list = (data.data || data.models || []).map(function (m) {
            return typeof m === 'string' ? m : m.id
          }).filter(Boolean)
        } catch (e) {}
      }
    } else if (state.serverConfig.hasKey) {
      try {
        var r = await fetch('/api/models')
        var d = await r.json()
        list = d.data || []
      } catch (e) {}
    }

    var cur = settings.mode === 'custom' ? settings.customModel : settings.model
    if (!list.length) {
      sel.innerHTML = '<option value="' + esc(cur || '') + '">' + esc(cur || '默认模型') + '</option>'
      return
    }
    sel.innerHTML = list
      .map(function (m) {
        return '<option value="' + esc(m) + '"' + (m === cur ? ' selected' : '') + '>' + esc(m) + '</option>'
      })
      .join('')
    // 如果当前模型不在列表里，加进去
    if (cur && list.indexOf(cur) < 0) {
      sel.innerHTML = '<option value="' + esc(cur) + '" selected>' + esc(cur) + '</option>' + sel.innerHTML
    }
    // 同步给设置里的 datalist
    var dl = $('model-options')
    if (dl) dl.innerHTML = list.map(function (m) { return '<option value="' + esc(m) + '">' }).join('')
  }

  async function refreshServerStatus() {
    try {
      var r = await fetch('/api/config')
      var d = await r.json()
      state.serverConfig = d
      var badge = $('key-badge')
      if (d.hasKey) {
        badge.textContent = '已连接'
        badge.classList.add('ok')
      } else {
        badge.textContent = '未配置 Key'
        badge.classList.remove('ok')
      }
    } catch (e) {
      $('key-badge').textContent = '服务器异常'
    }
  }

  /* ---------------- 事件绑定 ---------------- */

  function bind() {
    $('new-chat').onclick = function () { newChat(true); closeSidebarMobile() }
    $('collapse-btn').onclick = function () { $('sidebar').classList.remove('open') }
    $('open-sidebar').onclick = function () { $('sidebar').classList.add('open') }
    $('settings-btn').onclick = openSettings
    $('settings-close').onclick = function () { $('settings-modal').hidden = true }
    $('s-save').onclick = saveSettingsForm
    $('s-clear').onclick = function () {
      if (!confirm('清空全部对话？此操作不可恢复。')) return
      state.chats = []
      state.activeId = null
      saveChats()
      newChat(true)
      $('settings-modal').hidden = true
    }
    $('mode-server').onclick = function () { switchMode('server') }
    $('mode-custom').onclick = function () { switchMode('custom') }

    $('send').onclick = send
    $('stop').onclick = function () {
      if (state.ctrl) state.ctrl.abort()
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
      if (state.settings.mode === 'custom') state.settings.customModel = v
      else state.settings.model = v
      saveSettings()
    }

    document.querySelector('.modal-mask').onclick = function () {
      $('settings-modal').hidden = true
    }
  }

  /* ---------------- 启动 ---------------- */

  function boot() {
    bind()
    if (!state.chats.length) newChat(true)
    else state.activeId = state.chats[0].id
    renderSidebar()
    renderMessages()
    refreshServerStatus().then(refreshModelSelect)
    inputEl.focus()
  }

  boot()
})()
