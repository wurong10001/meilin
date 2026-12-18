/* 冒烟测试：新布局（顶栏标题/输入卡片/资料库/插件）+ 提供商接入 + 流式渲染
 * 跑法：URL=... KEY=... PORT=3456 node index.js 后，node test/smoke.cjs
 * （KEY 用假值也能跑：免费模型列表失败只影响「免费」分组，主链路走 mock）
 */
const { JSDOM, VirtualConsole } = require('/root/workspace/.devtools/node_modules/jsdom')
const fsMod = require('node:fs')
const pathMod = require('node:path')
const osMod = require('node:os')
const { execFileSync } = require('node:child_process')
const { indexedDB, IDBKeyRange } = require('fake-indexeddb')
const { startGitServer } = require('./git-http-server.cjs')
const errors = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms, label) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    try { if (fn()) return } catch (e) {}
    await sleep(60)
  }
  throw new Error('超时：' + label)
}

;(async () => {
  const vc = new VirtualConsole()
  // 已知环境限制：Monaco CDN 包内部调用 document.queryCommandSupported，jsdom 未实现该 API
  // （真实浏览器均支持），与 app 逻辑无关，过滤掉
  const ENV_ERR = /Could not load|404|Not implemented|anonymous define|queryCommandSupported/i
  vc.on('jsdomError', (e) => { const m = String(e && (e.message || e)); if (ENV_ERR.test(m)) return; errors.push(String(e && e.stack ? e.stack : m).split('\n').slice(0, 6).join(' | ')) })
  vc.on('error', (...a) => { const m = a.map((x) => String(x && x.stack ? x.stack : x)).join(' ').split('\n').slice(0, 6).join(' | '); if (ENV_ERR.test(m)) return; errors.push(m) })
  const dom = await JSDOM.fromURL('http://127.0.0.1:3456/', {
    runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(window) {
      // 工作台 VFS 用 LightningFS（IndexedDB）；jsdom 没有 IndexedDB，用 fake-indexeddb 注入
      window.indexedDB = indexedDB
      window.IDBKeyRange = IDBKeyRange
      window.structuredClone = globalThis.structuredClone
      window.TextEncoder = globalThis.TextEncoder
      window.TextDecoder = globalThis.TextDecoder
      window.WebAssembly = globalThis.WebAssembly
    }
  })
  const w = dom.window
  w.fetch = (u, opts) => globalThis.fetch(String(u).startsWith('http') ? u : 'http://127.0.0.1:3456' + String(u), opts)
  w.WebAssembly = globalThis.WebAssembly
  w.TextEncoder = globalThis.TextEncoder
  w.TextDecoder = globalThis.TextDecoder
  const doc = w.document
  const $ = (id) => doc.getElementById(id)

  const checks = []
  const ck = (name, ok) => checks.push([name, !!ok])

  // ---------- 1. 新布局结构 ----------
  await waitFor(() => $('chat-title') && doc.querySelectorAll('.chat-item').length > 0, 12000, 'boot 完成')
  await waitFor(() => !$('boot-loader'), 13000, '启动遮罩退出')
  ck('顶栏对话标题存在', $('chat-title').textContent.length > 0)
  ck('侧栏品牌使用 meilin 文本而非 M 图标', doc.querySelector('.sidebar-brand').textContent.trim() === 'meilin' && !doc.querySelector('.sidebar-logo'))
  ck('设置、资料库、插件和预览均使用全屏滑入面板', ['settings-modal', 'library-modal', 'plugins-modal', 'file-modal'].every((id) => $(id).classList.contains('slide-panel')))
  ck('模型下拉在输入卡片 chip 内', !!doc.querySelector('.model-chip #model-select'))
  ck('模型与思考强度由同一选择器控制', !!doc.querySelector('.model-chip #effort-chip'))
  ck('发送按钮在卡片底行', !!doc.querySelector('.composer-row #btn-action'))
  ck('附件按钮在卡片底行', !!doc.querySelector('.composer-row #attach-btn'))
  ck('输入卡片容器存在', !!doc.querySelector('.composer-card #input'))
  ck('侧栏资料库入口', !!$('library-btn'))
  ck('侧栏插件入口', !!$('plugins-btn'))
  ck('key-badge 移入侧栏底部', !!doc.querySelector('.sidebar-foot #key-badge'))
  ck('Library 模块挂载', !!w.Library)
  ck('Plugins 模块挂载', !!w.Plugins)
  ck('示例插件已安装', w.Plugins && w.Plugins.count() >= 1)
  const inlineMath = w.MD.render('质能方程 $E = mc^2$')
  const displayMath = w.MD.render('$$x = \\\\frac{-b}{2a}$$')
  ck('行内与块级公式定界符保留给 KaTeX', inlineMath.includes('$E = mc^2$') && displayMath.includes('$$x = \\\\frac{-b}{2a}$$'))

  // ---------- 2. 添加提供商（mock /models） ----------
  $('settings-btn').click()
  await waitFor(() => !$('settings-modal').hidden, 3000, '设置弹窗打开')
  const realFetch = globalThis.fetch
  let capturedBody = null
  globalThis.fetch = async (u, opts) => {
    const us = String(u)
    if (us.indexOf('api.openai.com') >= 0 && us.endsWith('/models')) {
      return { ok: true, status: 200, json: async () => ({ data: [
        { id: 'gpt-4o', thinking_effort: ['off', 'low', 'medium', 'high'] },
        { id: 'gpt-4o-mini' }, { id: 'o1' }
      ] }) }
    }
    return realFetch(u, opts)
  }
  $('p-name').value = 'OpenAI'
  $('p-base').value = 'https://api.openai.com/v1'
  $('p-key').value = 'sk-user-test'
  $('p-fetch').click()
  await waitFor(() => doc.querySelectorAll('[data-mcheck]').length === 3, 6000, '模型列表 3 项')
  const cbs = [...doc.querySelectorAll('[data-mcheck]')]
  cbs[0].checked = true
  cbs[1].checked = true
  $('s-save').click()
  await waitFor(() => $('settings-modal').hidden, 3000, '设置保存关闭')
  const sel = $('model-select')
  const groups = [...sel.querySelectorAll('optgroup')].map((g) => g.label)
  ck('提供商分组出现', groups.indexOf('OpenAI') >= 0)
  ck('OpenAI 组 2 个模型（勾选的）', (sel.querySelectorAll('optgroup')[groups.indexOf('OpenAI')] || { querySelectorAll: () => [] }).querySelectorAll('option').length === 2)
  ck('自动切到提供商模型', sel.value.indexOf(':gpt-4o') > 0)
  ck('localStorage 保存了提供商', JSON.parse(w.localStorage.getItem('providers')).length === 1)
  $('effort-chip').click()
  await waitFor(() => !$('effort-popover').hidden, 1500, '模型选择器打开')
  ck('统一菜单同时展示模型和可拖动思考滑条', !!$('model-options-list').querySelector('[data-model-value]') && $('s-thinking').type === 'range' && !$('s-thinking').hidden)
  const effortTicks = [...$('effort-ticks').querySelectorAll('[data-effort-index]')]
  ck('思考级别刻度按滑块档位等距对齐', effortTicks.length === 4 && effortTicks.every((tick, i) => Math.abs(parseFloat(tick.style.left) - i * 100 / 3) < 0.001))
  $('model-options-list').querySelector('[data-model-value$="gpt-4o-mini"]').click()
  await waitFor(() => sel.value.endsWith(':gpt-4o-mini'), 1500, '切换菜单模型')
  ck('菜单模型选项更新当前模型', JSON.parse(w.localStorage.getItem('activeModel')).model === 'gpt-4o-mini')
  await waitFor(() => $('effort-popover').hidden, 1500, '模型菜单收起')
  $('effort-chip').click()
  await waitFor(() => !$('effort-popover').hidden, 1500, '重新打开模型选择器')
  $('s-thinking').value = '3'
  $('s-thinking').dispatchEvent(new w.Event('input', { bubbles: true }))
  await waitFor(() => $('s-thinking-label').textContent === '高', 1500, '滑条切换到高强度')
  ck('滑条调整期间菜单保持打开', !$('effort-popover').hidden)
  ck('菜单思考档位写入设置', JSON.parse(w.localStorage.getItem('settings')).thinkingEffort === 'high')
  $('effort-chip').click()
  await waitFor(() => $('effort-popover').hidden, 1500, '关闭模型选择器')
  $('effort-chip').click()
  await waitFor(() => !$('effort-popover').hidden, 1500, '重新打开模型选择器')
  $('model-options-list').querySelector('[data-model-value$="gpt-4o"]').click()
  await waitFor(() => sel.value.endsWith(':gpt-4o'), 1500, '恢复测试模型')
  await waitFor(() => $('effort-popover').hidden, 1500, '模型菜单收起')

  // ---------- 3. 发消息（mock SSE，回复含代码块） ----------
  globalThis.fetch = async (u, opts) => {
    const us = String(u)
    if (us.indexOf('api.openai.com') >= 0 && us.endsWith('/chat/completions')) {
      capturedBody = JSON.parse(opts.body)
      const enc = new TextEncoder()
      const formulaReply = String.raw`行内公式 $E = mc^2$

$$x = \frac{-b}{2a}$$

$$\begin{pmatrix} a & b \\ c & d \end{pmatrix}$$

$$f(x) = \begin{cases} x^2, & x \geq 0 \\ -x, & x < 0 \end{cases}$$`
      const parts = ['好的：\n\n```python\nif True:\n    print("hi")\n```\n\n' + formulaReply, '']
      const stream = new globalThis.ReadableStream({
        start(c) {
          c.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [
            { index: 0, id: 'call-smoke-1', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Tokyo","units":"celsius"}' } }
          ] }, finish_reason: null }] }) + '\n\n'))
          c.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n'))
          parts.forEach((t) => c.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: t }, finish_reason: null }] }) + '\n\n')))
          c.enqueue(enc.encode('data: [DONE]\n\n'))
          c.close()
        }
      })
      return { ok: true, status: 200, body: stream }
    }
    return realFetch(u, opts)
  }
  $('input').value = '写个hello world $a^2 + b^2 = c^2$'
  $('btn-action').click()
  await waitFor(() => $('btn-action').classList.contains('stop'), 5000, '开始流式')
  await waitFor(() => !$('btn-action').classList.contains('stop'), 15000, '流式结束')
  await sleep(300)
  await waitFor(() => doc.querySelectorAll('.content .katex').length === 5, 5000, '行内、分式、矩阵和分段公式渲染')
  ck('本地 KaTeX 渲染行内、块级、矩阵和分段公式',
    doc.querySelectorAll('.msg.user .katex').length === 1 &&
    doc.querySelectorAll('.msg.assistant .katex').length === 4 &&
    doc.querySelectorAll('.msg.assistant .katex-display').length === 3)
  const msgs = [...doc.querySelectorAll('.msg .content')].map((n) => n.textContent)
  ck('提供商流式回复渲染', msgs.some((t) => t.indexOf('print("hi")') >= 0))
  ck('代码块默认文本为白色', w.getComputedStyle(doc.querySelector('.msg.assistant pre.code')).color === 'rgb(255, 255, 255)')
  ck('代码语法颜色保持内置高亮', !!doc.querySelector('.msg.assistant .tok-kw') && !doc.querySelector('.msg.assistant pre.code').classList.contains('monaco-colored'))
  ck('请求体带 thinking_effort', capturedBody && typeof capturedBody.thinking_effort === 'string')
  ck('代码块有保存按钮', !!doc.querySelector('.save-code'))
  ck('工具调用以思考链样式显示详情', !!doc.querySelector('.tool-call-block .tool-call-header') && /lookup_weather/.test(doc.querySelector('.tool-call-block').textContent))
  const toolHeader = doc.querySelector('.tool-call-header')
  toolHeader.click()
  ck('展开后显示工具调用参数', !doc.querySelector('.tool-call-content').hidden && /Tokyo/.test(doc.querySelector('.tool-call-content').textContent))
  ck('助手消息有存文件按钮', !!doc.querySelector('[data-savefile]'))
  ck('插件注入消息操作（字数）', !!doc.querySelector('[data-plugact]'))

  // ---------- 4. 资料库 ----------
  // 流式结束时自动收集已把代码块入库；手动保存应命中去重不新增
  ck('自动收集代码块入库', w.Library.list().some((f) => f.content.indexOf('print("hi")') >= 0))
  const before = w.Library.count()
  doc.querySelector('.save-code').click()
  await sleep(150)
  ck('手动保存去重不新增', w.Library.count() === before)
  const other = w.Library.add({ content: 'unique-smoke-' + Date.now(), lang: 'python', chatTitle: 'x' })
  ck('新内容可入库', other && w.Library.count() === before + 1)
  const dup = w.Library.add({ content: other.content, lang: 'python', chatTitle: 'x' })
  ck('重复内容去重', dup && dup.id === other.id && w.Library.count() === before + 1)
  w.Library.remove(other.id)
  $('library-btn').click()
  await waitFor(() => !$('library-modal').hidden, 2000, '资料库打开')
  ck('资料库列表渲染', doc.querySelectorAll('#lib-list .lib-item').length === w.Library.count())
  ck('每行有下载按钮', !!doc.querySelector('#lib-list .lib-dl'))
  ck('资料库文件类型与下载图标使用 SVG', !!doc.querySelector('#lib-list .lib-ico svg') && !!doc.querySelector('#lib-list .lib-dl svg'))
  // 文件菜单：重命名
  doc.querySelector('#lib-list .lib-more').click()
  ck('文件菜单三项', !$('ctx-menu').hidden && $('ctx-menu').querySelectorAll('button').length === 3)
  ck('文件菜单操作图标使用 SVG', [...$('ctx-menu').querySelectorAll('button')].every((b) => !!b.querySelector('svg')))
  $('ctx-menu').hidden = true
  $('library-close').click()

  // ---------- 5. 会话菜单：置顶 / 重命名 ----------
  doc.querySelector('.chat-item .more').click()
  await waitFor(() => !$('ctx-menu').hidden, 1500, '会话菜单打开')
  const menuLabels = [...$('ctx-menu').querySelectorAll('button')].map((b) => b.textContent)
  ck('菜单含置顶/重命名/删除', menuLabels.length === 3 && /置顶/.test(menuLabels[0]) && /重命名/.test(menuLabels[1]) && /删除/.test(menuLabels[2]))
  ck('会话菜单操作图标使用 SVG', [...$('ctx-menu').querySelectorAll('button')].every((b) => !!b.querySelector('svg')))
  $('ctx-menu').querySelector('button').click() // 置顶
  await waitFor(() => !!doc.querySelector('.chat-item .pin'), 2000, '置顶图标出现')
  ck('置顶标记使用 SVG', !!doc.querySelector('.chat-item .pin svg'))
  ck('置顶写入存储', JSON.parse(w.localStorage.getItem('chats')).some((c) => c.pinned))
  $('chat-title-btn').click()
  await waitFor(() => !$('rename-modal').hidden, 1500, '重命名弹窗')
  $('rename-input').value = '冒烟改名'
  $('rename-ok').click()
  await waitFor(() => $('chat-title').textContent === '冒烟改名', 1500, '顶栏标题更新')
  ck('顶栏标题联动重命名', true)

  // ---------- 6. 插件面板 ----------
  $('plugins-btn').click()
  await waitFor(() => !$('plugins-modal').hidden, 2000, '插件面板打开')
  ck('插件列表渲染', doc.querySelectorAll('#plugin-list .lib-item').length >= 1)
  ck('插件类型图标使用 SVG', !!doc.querySelector('#plugin-list .lib-ico svg'))
  ck('插件启停开关', !!doc.querySelector('[data-ptoggle]'))
  // 安装一个会报错的插件应被拒绝且不落盘
  const pc = w.Plugins.count()
  $('plugin-code').value = '({ init: function(){ throw new Error("boom") } })'
  $('plugin-install').click()
  await sleep(200)
  ck('出错插件安装被拒绝', w.Plugins.count() === pc)
  $('plugins-close').click()

  // ---------- 7. 旧功能回归 ----------
  const tBtn = $('theme-toggle')
  ck('主题按钮存在', !!tBtn)
  if (tBtn) {
    tBtn.click()
    const t1 = doc.documentElement.getAttribute('data-theme')
    ck('主题切换响应', t1 === 'light' || t1 === 'dark')
    tBtn.click()
    ck('再点切回', doc.documentElement.getAttribute('data-theme') !== t1)
  }
  ck('移动端遮罩层存在', !!$('sidebar-backdrop'))
  const quickNew = $('quick-new-chat')
  ck('快捷新建按钮存在', !!quickNew)
  if (quickNew) {
    const n = doc.querySelectorAll('.chat-item').length
    quickNew.click()
    ck('快捷新建可用', doc.querySelectorAll('.chat-item').length === n + 1)
  }
  const search = $('chat-search')
  if (search) {
    search.value = '__没有这条聊天__'
    search.dispatchEvent(new w.Event('input', { bubbles: true }))
    ck('搜索过滤', !doc.querySelector('.chat-item') && /没有匹配/.test($('chat-list').textContent))
    search.value = ''
    search.dispatchEvent(new w.Event('input', { bubbles: true }))
  }
  ck('会话切换持久化 activeChatId', !!w.localStorage.getItem('activeChatId'))

  // ---------- 3.5 思考链展开/折叠 ----------
  // 新开一个对话，用「分片 + 间隔」的 SSE 模拟真实流式思考
  $('quick-new-chat').click()
  await sleep(200)
  globalThis.fetch = async (u, opts) => {
    const enc = new TextEncoder()
    const queue = []
    const push = (delta) => queue.push('data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n')
    ;['正在分析需求', '，先看边界条件', '，再定最终方案'].forEach((t) => push({ reasoning_content: t }))
    ;['思考完毕，', '这是答案正文。'].forEach((t) => push({ content: t }))
    queue.push('data: [DONE]\n\n')
    const stream = new globalThis.ReadableStream({
      start(c) {
        ;(function pump() {
          const chunk = queue.shift()
          if (!chunk) { c.close(); return }
          c.enqueue(enc.encode(chunk))
          setTimeout(pump, 70)
        })()
      }
    })
    return { ok: true, status: 200, body: stream }
  }
  $('input').value = '请思考后回答'
  $('btn-action').click()
  await waitFor(() => doc.querySelectorAll('.msg.assistant .thinking-block').length > 0, 5000, '流式中出现思考块')
  const streamMsgs = doc.querySelectorAll('.msg.assistant')
  ck('思考链块在流式中出现', !!streamMsgs.length && !!doc.querySelector('.msg.assistant .thinking-block'))
  ck('流式中是思考中状态', !!doc.querySelector('.msg.assistant .thinking-status'))
  ck('流式中思考块有图钉可点区域', !!doc.querySelector('.msg.assistant .thinking-toggle-btn'))
  // 流式期间点击展开
  doc.querySelector('.msg.assistant .thinking-header').click()
  await sleep(80)
  ck('流式中可展开（事件委托生效）', doc.querySelector('.msg.assistant .thinking-content').classList.contains('expanded'))
  // 等后续 delta 到来后展开状态应保留（状态表恢复，不被重渲染拍回折叠）
  await sleep(320)
  ck('流式重渲染后展开状态保留', doc.querySelector('.msg.assistant .thinking-content').classList.contains('expanded'))
  // 流式中再点折叠
  doc.querySelector('.msg.assistant .thinking-header').click()
  await sleep(80)
  ck('流式中可折叠', !doc.querySelector('.msg.assistant .thinking-content').classList.contains('expanded'))
  // 流式结束后
  await waitFor(() => !$('btn-action').classList.contains('stop'), 15000, '思考链流式结束')
  await sleep(300)
  const finalBlock = doc.querySelector('.msg.assistant .thinking-block')
  ck('完成后是思考过程块', !!finalBlock && finalBlock.classList.contains('thinking-complete'))
  const finalContent = finalBlock ? finalBlock.querySelector('.thinking-content') : null
  const finalBtn = finalBlock ? finalBlock.querySelector('.thinking-toggle-btn') : null
  ck('完成后默认折叠且内容为空', !!finalContent && !finalContent.classList.contains('expanded') && finalContent.innerHTML === '')
  // 完成后点击展开
  finalBlock.querySelector('.thinking-header').click()
  await sleep(100)
  ck('完成后可展开', finalContent.classList.contains('expanded'))
  ck('展开显示思考全文', finalContent.textContent.indexOf('正在分析需求') >= 0 && finalContent.textContent.indexOf('再定最终方案') >= 0)
  ck('展开时按钮显示折叠', finalBtn.textContent === '折叠')
  const bodyClone = doc.querySelector('.msg.assistant .content').cloneNode(true)
  bodyClone.querySelectorAll('.thinking-block').forEach((n) => n.remove())
  ck('正文不含思考内容', !bodyClone.textContent.includes('正在分析需求'))
  ck('正文含答案内容', doc.querySelector('.msg.assistant .content').textContent.includes('这是答案正文'))
  // 再点折叠回去
  finalBlock.querySelector('.thinking-header').click()
  await sleep(100)
  ck('完成后可折叠', !finalContent.classList.contains('expanded') && finalContent.innerHTML === '')
  // 任务一：展开规则解除 max-height 2400px 限制
  let expandedRule = null
  for (const sheet of doc.styleSheets) {
    try {
      for (const r of sheet.cssRules) {
        if (r.selectorText === '.thinking-complete .thinking-content.expanded') expandedRule = r
      }
    } catch (e) {}
  }
  ck('思考链展开规则解除高度限制', !!expandedRule && expandedRule.style.maxHeight === 'none')

  // ---------- 8. 终端 / 工作模式（侧滑面板 + 右上角弹簧按钮） ----------
  globalThis.fetch = realFetch
  const crypto = require('node:crypto')
  const tmpRoot = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'meilin-smoke-git-'))
  const bareDir = pathMod.join(tmpRoot, 'repo.git')
  const workDir = pathMod.join(tmpRoot, 'work')
  try {
    execFileSync('git', ['init', '--bare', '-b', 'main', bareDir], { stdio: 'ignore' })
    execFileSync('git', ['clone', '-q', bareDir, workDir], { stdio: 'ignore' })
    execFileSync('git', ['-C', workDir, 'config', 'user.email', 'smoke@test'])
    execFileSync('git', ['-C', workDir, 'config', 'user.name', 'smoke'])
    fsMod.writeFileSync(pathMod.join(workDir, 'hello.txt'), 'hello\n')
    execFileSync('git', ['-C', workDir, 'add', '.'])
    execFileSync('git', ['-C', workDir, 'commit', '-qm', 'init'], { stdio: 'ignore' })
    execFileSync('git', ['-C', workDir, 'push', '-q', 'origin', 'main'], { stdio: 'ignore' })
  } catch (e) { console.log('   [git 测试仓库准备失败] ' + (e && e.message)) }
  const gitSrv = await startGitServer(tmpRoot)
  const gitUrl = 'http://127.0.0.1:' + gitSrv.port + '/repo.git'

  const termBtn = $('terminal-btn')
  ck('右上角圆形终端按钮存在（SVG 图标）', !!termBtn && !!termBtn.querySelector('svg'))
  ck('默认聊天模式：终端按钮停在屏幕外（无 show）', !!termBtn && !termBtn.classList.contains('show'))
  ck('默认聊天模式：终端面板隐藏，聊天消息可见', $('terminal-panel').hidden && !$('messages').hidden)
  ck('终端面板复用 slide-panel 全屏侧滑结构',
    $('terminal-panel').classList.contains('slide-panel') &&
    !!$('terminal-panel').querySelector('.modal-body') &&
    !!$('terminal-panel').querySelector('.modal-mask'))
  ck('终端面板含独立命令输入框与输出区', !!$('terminal-input') && !!$('terminal-form') && !!$('wb-output') && !!$('wb-path'))
  ck('模型选择器旁有模式切换 chip（保留备用入口）', !!$('mode-chip') && $('mode-chip').previousElementSibling === doc.querySelector('.model-chip'))
  const chatTitleBefore = $('chat-title').textContent

  // 方式一：输入区模式 chip 进入终端
  $('mode-chip').click()
  await waitFor(() => !$('ctx-menu').hidden, 1500, '模式菜单打开')
  const modeLabels = [...$('ctx-menu').querySelectorAll('button')].map((b) => b.textContent)
  ck('模式菜单含聊天/工作模式两项', modeLabels.some((t) => /聊天模式/.test(t)) && modeLabels.some((t) => /工作模式/.test(t)))
  ck('模式菜单项带 SVG 图标', $('ctx-menu').querySelectorAll('svg').length >= 2)
  $('ctx-menu').querySelectorAll('button')[1].click()
  await waitFor(() => termBtn.classList.contains('show'), 1500, '右上角按钮滑入')
  await waitFor(() => $('wb-output') && $('wb-output').textContent.includes('meilin 工作模式'), 4000, '工作模式初始化')
  ck('工作模式不自动打开终端面板（聊天输入框不被遮挡）', $('terminal-panel').hidden)
  ck('工作模式不隐藏聊天消息区（聊天布局保留）', !$('messages').hidden)
  ck('右上角按钮滑入（show）', termBtn.classList.contains('show'))
  ck('终端按钮默认是打开终端', termBtn.getAttribute('aria-label') === '打开终端')
  ck('模式 chip 与终端按钮状态同步', $('mode-chip-label').textContent === '工作模式')
  ck('模式持久化到 settings', JSON.parse(w.localStorage.getItem('settings')).mode === 'workbench')
  ck('聊天输入框保持可用（工作模式仍可与 AI 对话）', $('input').placeholder === '发送消息' && $('btn-action').title === '发送')

  // 右上角按钮手动打开终端面板
  termBtn.click()
  await waitFor(() => !$('terminal-panel').hidden, 1500, '终端面板滑入')
  ck('右上角按钮手动打开终端面板', !$('terminal-panel').hidden)
  ck('面板打开后终端按钮切换为返回聊天', termBtn.getAttribute('aria-label') === '返回聊天')

  // 通过终端输入框 + 表单提交执行命令
  const wbOut = () => $('wb-output').textContent
  const clearWb = async () => { $('wb-clear').click(); await sleep(30) }
  const runTerm = (cmd) => {
    $('terminal-input').value = cmd
    $('terminal-form').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }))
  }
  runTerm('help')
  await waitFor(() => wbOut().includes('可用命令'), 3000, '终端 help')
  ck('终端表单提交执行命令', wbOut().includes('git clone') && wbOut().includes('sha1'))
  await clearWb()
  runTerm('pwd')
  await waitFor(() => wbOut().includes('/workspace'), 3000, '终端 pwd')
  runTerm('mkdir demo')
  await waitFor(() => wbOut().includes('已创建目录'), 3000, '终端 mkdir')
  runTerm('write demo/a.txt hello')
  await waitFor(() => wbOut().includes('已写入'), 3000, '终端 write')
  await clearWb()
  runTerm('cat demo/a.txt')
  await waitFor(() => wbOut().includes('hello'), 3000, '终端 cat')
  runTerm('ls')
  await waitFor(() => wbOut().includes('demo/'), 3000, '终端 ls')
  ck('终端 VFS 读写命令可用（mkdir/write/cat/ls）', true)
  $('terminal-input').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
  ck('终端输入框支持 ↑ 命令历史', $('terminal-input').value.length > 0)

  // MoonBit wasm32 SHA-1
  await clearWb()
  runTerm('sha1 abc')
  await waitFor(() => wbOut().includes('a9993e364706816aba3e25717850c26c9cd0d89d'), 5000, 'MoonBit sha1')
  ck('MoonBit wasm32 SHA-1 结果正确', true)
  await clearWb()
  runTerm('git hash-object demo/a.txt')
  await waitFor(() => wbOut().includes('b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0'), 5000, 'git hash-object')
  ck('MoonBit wasm32 计算 Git blob SHA-1 正确', true)

  // Git 增量：本地 smart HTTP + 代理（Worker /api/git-proxy）
  await clearWb()
  runTerm('git clone ' + gitUrl + ' demo-repo')
  await waitFor(() => wbOut().includes('克隆完成') || wbOut().includes('✗'), 30000, 'git clone')
  ck('git clone 成功（经本地代理）', wbOut().includes('克隆完成'), wbOut().slice(0, 200))
  if (wbOut().includes('克隆完成')) {
    runTerm('cd demo-repo')
    await waitFor(() => $('wb-path').textContent === '/workspace/demo-repo', 3000, 'cd 仓库')
    ck('cd 更新当前目录', true)
    runTerm('git log')
    await waitFor(() => wbOut().includes('init'), 5000, 'git log')
    ck('git log 显示提交', true)
    runTerm('git status')
    await waitFor(() => wbOut().includes('工作区干净'), 5000, 'git status')
    ck('git status 干净', true)
    // 远端新提交 → fetch → pull
    fsMod.writeFileSync(pathMod.join(workDir, 'world.txt'), 'world\n')
    execFileSync('git', ['-C', workDir, 'add', '.'])
    execFileSync('git', ['-C', workDir, 'commit', '-qm', 'second commit'], { stdio: 'ignore' })
    execFileSync('git', ['-C', workDir, 'push', '-q', 'origin', 'main'], { stdio: 'ignore' })
    await clearWb()
    runTerm('git fetch')
    await waitFor(() => wbOut().includes('拉取完成') || wbOut().includes('✗'), 15000, 'git fetch')
    ck('git fetch 拉取增量成功', wbOut().includes('拉取完成'), wbOut().slice(0, 200))
    runTerm('git pull')
    await waitFor(() => wbOut().includes('已更新') || wbOut().includes('✗'), 15000, 'git pull')
    ck('git pull 快进成功', wbOut().includes('已更新'), wbOut().slice(0, 200))
    await clearWb()
    runTerm('cat world.txt')
    await waitFor(() => wbOut().includes('world'), 5000, 'pull 后读文件')
    ck('pull 后新文件出现在工作区', true)
  }

  // 右上角圆形按钮：关闭终端面板（模式仍是工作模式）
  termBtn.click()
  await waitFor(() => $('terminal-panel').hidden, 2000, '按钮关闭面板')
  ck('右上角按钮关闭面板：按钮仍在（工作模式）', termBtn.classList.contains('show') && $('mode-chip-label').textContent === '工作模式')
  ck('聊天布局完整', !$('messages').hidden && $('input').placeholder === '发送消息' && doc.querySelectorAll('.msg').length > 0)
  ck('聊天标题保持', $('chat-title').textContent === chatTitleBefore || $('chat-title').textContent.length > 0)

  // 通过模式 chip 切回聊天（按钮滑回屏幕外）
  $('mode-chip').click()
  await waitFor(() => !$('ctx-menu').hidden, 1500, '模式菜单打开2')
  $('ctx-menu').querySelectorAll('button')[0].click()
  await waitFor(() => !doc.body.classList.contains('mode-workbench'), 2000, 'chip 退出工作模式')
  ck('模式 chip 切回聊天：按钮滑回屏幕外', !termBtn.classList.contains('show') && $('mode-chip-label').textContent === '聊天')
  gitSrv.server.close()
  try { fsMod.rmSync(tmpRoot, { recursive: true, force: true }) } catch (e) {}

ck('无致命 JS 错误', errors.length === 0)
  let fail = 0
  for (const [name, ok] of checks) { console.log((ok ? '  ✔ ' : '  ✘ ') + name); if (!ok) fail++ }
  if (errors.length) console.log('   错误：\n   ' + errors.slice(0, 5).join('\n   '))
  console.log(fail ? '\nRESULT: FAIL' : '\nRESULT: PASS')
  process.exit(fail ? 1 : 0)
})().catch((e) => { console.log('RESULT: FAIL — ' + (e && e.stack || e)); process.exit(1) })
