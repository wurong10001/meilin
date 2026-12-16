/* 思考链端到端夹具：在真页面里用假 SSE 流驱动 Meilin 的发送流程，验证渲染
 * 由 test/thinking.e2e.cjs 通过 CDP 注入执行，返回 JSON 结果。
 * 不发真实请求、不耗配额；只接管 window.fetch。
 */
(function () {
  var realFetch = window.fetch.bind(window)

  function makeSSE(events, gap) {
    var enc = new TextEncoder()
    var i = 0
    return {
      ok: true,
      status: 200,
      body: {
        getReader: function () {
          return {
            read: function () {
              if (i >= events.length) return Promise.resolve({ done: true })
              var e = events[i++]
              var line = 'data: ' + JSON.stringify(e) + '\n\n'
              return new Promise(function (res) {
                setTimeout(function () { res({ done: false, value: enc.encode(line) }) }, gap)
              })
            }
          }
        }
      },
      text: function () { return Promise.resolve('') }
    }
  }

  function sseEvents(mode) {
    var think = [
      '用户想比较 9.11 和 9.9，需要逐位比较。',
      '十分位 1 对 9，9 更大，所以 9.9 更大。',
      '要提醒用户注意别把版本号当成小数。',
      '结论简短，先给答案再解释。'
    ]
    var answer = '9.9 更大。\n\n因为十分位上 9 大于 1，所以 9.9 > 9.11。'
    var evs = []
    if (mode === 'reasoning') {
      think.forEach(function (l, i) { evs.push({ choices: [{ delta: { reasoning_content: l + (i % 2 ? '\n' : ' ') } }] }) })
      evs.push({ choices: [{ delta: { content: answer.slice(0, 8) } }] })
      answer.slice(8).match(/[\s\S]{1,8}/g).forEach(function (s) { evs.push({ choices: [{ delta: { content: s } }] }) })
    } else {
      evs.push({ choices: [{ delta: { content: '<|analysis|>' + think.join('\n') + '\n' } }] })
      evs.push({ choices: [{ delta: { content: '</think>\n\n' + answer.slice(0, 8) } }] })
      answer.slice(8).match(/[\s\S]{1,8}/g).forEach(function (s) { evs.push({ choices: [{ delta: { content: s } }] }) })
    }
    evs.push({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    evs.push({ usage: { prompt_tokens: 12, completion_tokens: 40, total_tokens: 52, completion_tokens_details: { reasoning_tokens: 30 } } })
    evs.push('[DONE]')
    return evs
  }

  function install(mode) {
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url) || ''
      if (/\/api\/chat|\/chat\/completions/.test(url)) {
        return Promise.resolve(makeSSE(sseEvents(mode), 120))
      }
      return realFetch(input, init)
    }
  }

  function restore() { window.fetch = realFetch }

  function q(s) { return document.querySelector(s) }
  function qn(s) { return Array.prototype.slice.call(document.querySelectorAll(s)) }

  function snap() {
    var blocks = qn('.thinking-block').map(function (b) {
      var c = b.querySelector('.thinking-content')
      var r = c ? c.getBoundingClientRect() : null
      return {
        cls: b.className,
        label: (b.querySelector('.thinking-label') || {}).textContent,
        text: c ? c.textContent.replace(/\s+/g, ' ').trim() : '',
        len: c ? c.textContent.trim().length : 0,
        h: r ? Math.round(r.height) : 0,
        scrollH: c ? c.scrollHeight : 0,
        expanded: c ? c.classList.contains('expanded') : false,
        hasBtn: !!b.querySelector('.thinking-toggle-btn')
      }
    })
    var content = q('.msg.streaming .content') || qn('.msg .content').pop()
    return {
      blocks: blocks,
      answerLen: content ? content.textContent.replace(/\s+/g, ' ').trim().length : 0,
      streaming: !!q('.msg.streaming')
    }
  }

  function send(text) {
    var input = q('#input')
    var btn = q('#btn-action')
    input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
    btn.click()
  }

  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }

  async function run(mode) {
    install(mode)
    // 开一个干净对话
    var nc = q('#new-chat')
    if (nc) nc.click()
    await wait(150)

    send('9.11 和 9.9 哪个大？')

    // 流式期间采样：确认思考链在「思考中」态逐段变长
    var liveSamples = []
    for (var k = 0; k < 14; k++) {
      var s = snap()
      liveSamples.push({ t: k, len: (s.blocks[0] || {}).len || 0, label: (s.blocks[0] || {}).label || '', streaming: s.streaming })
      await wait(70)
      if (!s.streaming && s.blocks.length) break
    }

    // 等流结束
    for (var j = 0; j < 40; j++) {
      if (!snap().streaming) break
      await wait(80)
    }
    await wait(200)
    var after = snap()

    // 点思考链标题展开
    var header = q('.thinking-block .thinking-header')
    var clicked = false
    if (header) { header.click(); clicked = true; await wait(300) }
    var expanded = snap()

    restore()
    return { mode: mode, liveSamples: liveSamples, after: after, expanded: expanded, clickedHeader: clicked }
  }

  window.__TH_E2E = { run: run, restore: restore }
})()
