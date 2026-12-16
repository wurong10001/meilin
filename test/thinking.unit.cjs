// 从 app.js 里抽出思考链相关纯函数做单元验证（与线上代码同一份逻辑）
function sanitizeContent(text) {
  var t = String(text == null ? '' : text)
  t = t.replace(/<ds_safety>[\s\S]*?<\/ds_safety>/g, '')
  var aIdx = t.indexOf('<|analysis|>')
  var tIdx = t.indexOf('</think>')
  if (aIdx >= 0 && tIdx > aIdx) {
    var thinking = t.slice(aIdx + '<|analysis|>'.length, tIdx).trim()
    var answer = t.slice(tIdx + '</think>'.length).trim()
    t = (thinking ? '<thinking>' + thinking + '</thinking>\n\n' : '') + answer
  } else if (aIdx >= 0) {
    var thinking2 = t.slice(aIdx + '<|analysis|>'.length).trim()
    t = thinking2 ? '<thinking>' + thinking2 : ''
  }
  t = t.replace(/<\|[^|]*\|>/g, '')
  t = t.replace(/<\/?assistant\d*>/gi, '')
  t = t.replace(/<\/?(system|user)>/gi, '')
  t = t.replace(/^(?:final|visible|analysis|commentary|internal|reasoning)\s*/i, '')
  t = t.replace(/\n{3,}/g, '\n\n').trim()
  return t
}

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

function visibleText(clean) {
  return splitThinking(clean)
    .filter(function (s) { return s.kind === 'text' })
    .map(function (s) { return s.text })
    .join('')
    .trim()
}

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

let pass = 0
let fail = 0
function ok(c, n, d) {
  if (c) pass++; else { fail++; console.log('✘ ' + n + (d ? ' :: ' + d : '')) }
}

// 1. 未闭合的 inline 思考：不能伪造闭合标签，isThinking 要能判出
var openInline = sanitizeContent('<|analysis|>先想\n再想')
ok(/<thinking>/.test(openInline) && !/<\/thinking>/.test(openInline), '未闭合思考不伪造标签', JSON.stringify(openInline))
ok(splitThinking(openInline).filter((s) => s.kind === 'think')[0].open === true, '未闭合片段 open=true')

// 2. 已闭合的 inline：转成 <thinking> + 正文
var closedInline = sanitizeContent('<|analysis|>想\n</think>\n\n答案')
ok(/^<thinking>想<\/thinking>\n\n答案$/.test(closedInline), '已闭合转标准标签', JSON.stringify(closedInline))

// 3. 多段思考：正文夹在中间不丢
var multi = '<thinking>甲</thinking>\n\n正文<thinking>乙</thinking>尾部'
var segs = splitThinking(multi)
ok(segs.length === 4, '多段切成4片段(think,text,think,text)', segs.length)
ok(segs[0].kind === 'think' && segs[1].kind === 'text' && segs[2].kind === 'think' && segs[3].kind === 'text', '片段顺序正确', segs.map((s) => s.kind).join(','))
ok(segs[1].text.indexOf('正文') >= 0, '中间正文保留')
ok(segs[3].text === '尾部', '尾部正文保留')
ok(visibleText(multi) === '正文尾部', 'visibleText 去掉全部思考', JSON.stringify(visibleText(multi)))

// 4. 思考里带特殊字符：data-text 转义不破坏原文
var tricky = '<thinking>a <b> "q" &amp;</thinking>\n\n正文'
ok(esc(tricky).indexOf('&lt;b&gt;') > 0, 'data-text 转义尖括号')
ok(visibleText(tricky) === '正文', '带特殊字符仍正确去思考')

// 5. 没有思考：原样
ok(visibleText(sanitizeContent('纯正文')) === '纯正文', '无思考不受影响')

// 6. 控制标记清理
ok(sanitizeContent('<ds_safety>x</ds_safety>答案').indexOf('ds_safety') < 0, 'ds_safety 被清除')

console.log('\n通过 ' + pass + ' / 失败 ' + fail)
process.exit(fail ? 1 : 0)
