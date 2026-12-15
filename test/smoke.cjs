/* 冒烟测试：模型分组下拉 + 添加提供商勾选 + 免费模型发消息
 * 跑法：node test/smoke.cjs（需先启动：URL=... KEY=... node index.js）
 */
const { JSDOM, VirtualConsole } = require('/root/workspace/.devtools/node_modules/jsdom')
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
  vc.on('jsdomError', (e) => { const m = String(e && (e.message || e)); if (/Could not load|404/i.test(m)) return; errors.push(m) })
  vc.on('error', (...a) => errors.push(a.map(String).join(' ')))
  const dom = await JSDOM.fromURL('http://127.0.0.1:3456/', {
    runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true, virtualConsole: vc
  })
  const w = dom.window
  w.fetch = (u, opts) => globalThis.fetch(String(u).startsWith('http') ? u : 'http://127.0.0.1:3456' + String(u), opts)
  w.WebAssembly = globalThis.WebAssembly
  w.TextEncoder = globalThis.TextEncoder
  w.TextDecoder = globalThis.TextDecoder

  await waitFor(() => w.document.getElementById('model-select').options.length > 0, 12000, '模型下拉渲染')

  const checks = []
  const sel = w.document.getElementById('model-select')

  // 1. 免费分组存在
  const groups = [...sel.querySelectorAll('optgroup')].map((g) => g.label)
  checks.push(['有「免费」分组', groups.indexOf('免费') >= 0])
  checks.push(['分组数 = 1（还没加提供商）', groups.length === 1])

  // 2. 打开设置，添加提供商（mock 一个 /models 响应）
  w.document.getElementById('settings-btn').click()
  await waitFor(() => !w.document.getElementById('settings-modal').hidden, 3000, '设置弹窗打开')

  const realFetch = globalThis.fetch
  globalThis.fetch = async (u, opts) => {
    if (String(u).endsWith('/models') && String(u).indexOf('api.openai.com') >= 0) {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }, { id: 'o1' }] }) }
    }
    return realFetch(u, opts)
  }
  w.document.getElementById('p-name').value = 'OpenAI'
  w.document.getElementById('p-base').value = 'https://api.openai.com/v1'
  w.document.getElementById('p-key').value = 'sk-user-test'
  w.document.getElementById('p-fetch').click()
  await waitFor(() => w.document.querySelectorAll('[data-mcheck]').length === 3, 6000, '模型列表 3 项')

  // 3. 勾选其中两个
  const cbs = [...w.document.querySelectorAll('[data-mcheck]')]
  cbs[0].checked = true
  cbs[1].checked = true
  w.document.getElementById('s-save').click()
  await waitFor(() => w.document.getElementById('settings-modal').hidden, 3000, '设置保存关闭')

  // 4. 下拉出现两个分组
  const groups2 = [...sel.querySelectorAll('optgroup')].map((g) => g.label)
  checks.push(['分组 = 免费 + OpenAI', groups2.length === 2 && groups2[1] === 'OpenAI'])
  const aiModels = [...sel.querySelectorAll('optgroup')[1].querySelectorAll('option')].map((o) => o.textContent)
  checks.push(['OpenAI 组 2 个模型（勾选的）', aiModels.length === 2])
  checks.push(['自动切到 gpt-4o', sel.value.indexOf(':gpt-4o') > 0])

  // 5. 提供商列表显示 1 个
  checks.push(['localStorage 保存了提供商', JSON.parse(w.localStorage.getItem('providers')).length === 1])

  // 6. 免费模型发消息（用假上游 SSE：切回免费模型）
  const realFetch2 = globalThis.fetch
  globalThis.fetch = async (u, opts) => {
    if (String(u).endsWith('/api/chat')) {
      const enc = new w.TextEncoder()
      const chunks = [
        { choices: [{ index: 0, delta: { content: '你好' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
      ]
      const stream = new w.ReadableStream({
        start(c) {
          chunks.forEach((x) => c.enqueue(enc.encode('data: ' + JSON.stringify(x) + '\n\n')))
          c.enqueue(enc.encode('data: [DONE]\n\n'))
          c.close()
        }
      })
      return { ok: true, status: 200, body: stream }
    }
    return realFetch2(u, opts)
  }
  sel.value = 'server:deepseek-chat'
  sel.dispatchEvent(new w.Event('change', { bubbles: true }))
  w.document.getElementById('input').value = '你好'
  w.document.getElementById('send').click()
  await waitFor(() => !w.document.getElementById('stop').hidden, 5000, '开始流式')
  await waitFor(() => w.document.getElementById('stop').hidden, 15000, '流式结束')
  await sleep(200)
  const msgs = [...w.document.querySelectorAll('.msg .content')].map((n) => n.textContent)
  checks.push(['免费模型收到流式回复', msgs.some((t) => t.indexOf('你好') >= 0)])

  // 7. 自定义模型走提供商域名（验证请求 URL）
  let hitUrl = null
  const realFetch3 = globalThis.fetch
  globalThis.fetch = async (u, opts) => {
    if (String(u).indexOf('openai.com') >= 0) { hitUrl = String(u); throw new Error('mock-stop') }
    return realFetch3(u, opts)
  }
  sel.value = sel.querySelectorAll('optgroup')[1].querySelector('option').value
  sel.dispatchEvent(new w.Event('change', { bubbles: true }))
  w.document.getElementById('input').value = '测试'
  w.document.getElementById('send').click()
  await sleep(500)
  checks.push(['直连提供商域名（不经服务器）', hitUrl === 'https://api.openai.com/v1/chat/completions'])

  // 8. 主题切换（云端新增）
  const doc = w.document.documentElement
  const tBtn = w.document.getElementById('theme-toggle')
  checks.push(['主题按钮存在', !!tBtn])
  if (tBtn) {
    tBtn.click()
    const t1 = doc.getAttribute('data-theme')
    checks.push(['点切换有主题响应', t1 === 'light' || t1 === 'dark'])
    tBtn.click()
    const t2 = doc.getAttribute('data-theme')
    checks.push(['再点切回', t2 !== t1])
  } else checks.push(['主题按钮存在', false])

  // 9. 侧边栏 backdrop
  checks.push(['移动端遮罩层存在', !!w.document.getElementById('sidebar-backdrop')])

  // 10. ChatGPT 触摸版控件
  const quickNew = w.document.getElementById('quick-new-chat')
  checks.push(['触摸版新建聊天按钮存在', !!quickNew])
  if (quickNew) {
    const before = w.document.querySelectorAll('.chat-item').length
    quickNew.click()
    checks.push(['新建聊天按钮可用', w.document.querySelectorAll('.chat-item').length === before + 1])
  }
  const search = w.document.getElementById('chat-search')
  checks.push(['聊天搜索框存在', !!search])
  if (search) {
    search.value = '__没有这条聊天__'
    search.dispatchEvent(new w.Event('input', { bubbles: true }))
    checks.push(['聊天搜索可过滤', !w.document.querySelector('.chat-item') && /没有匹配/.test(w.document.getElementById('chat-list').textContent)])
    search.value = ''
    search.dispatchEvent(new w.Event('input', { bubbles: true }))
  }
  checks.push(['文本附件按钮存在', !!w.document.getElementById('attach-btn')])
  const mic = w.document.getElementById('mic-btn')
  checks.push(['语音输入按钮存在', !!mic])
  if (mic) {
    mic.click()
    checks.push(['不支持语音时有提示', /语音输入/.test(w.document.getElementById('toast').textContent)])
  }

  checks.push(['无致命 JS 错误', errors.length === 0])
  let fail = 0
  for (const [name, ok] of checks) { console.log((ok ? '  ✔ ' : '  ✘ ') + name); if (!ok) fail++ }
  if (errors.length) console.log('   错误：\n   ' + errors.join('\n   '))
  console.log(fail ? '\nRESULT: FAIL' : '\nRESULT: PASS')
  process.exit(fail ? 1 : 0)
})().catch((e) => { console.log('RESULT: FAIL — ' + (e && e.stack || e)); process.exit(1) })
