/*!
 * markdown.js —— 轻量 Markdown 渲染 + 代码高亮（零依赖 / 纯离线 / 手机端友好）
 *
 * 对外（挂 globalThis.MD）：
 *   MD.render(src)            markdown -> 安全 HTML（先整体转义，再按语法重建标签）
 *   MD.escape(s)              HTML 转义
 *   MD.highlight(code, lang)  轻量 tokenizer -> <span class="tok-*"> 拼接的 HTML；未知语言返回已转义纯文本
 *   MD.renderInline(src)      只处理行内语法（粗体/斜体/删除线/行内代码/链接）
 *
 * 设计约束：
 *   1. 传统脚本（IIFE），可直接被 <script> 加载，也能在 Node 里 require。
 *   2. 全程"先转义、再拼标签"：用户内容永远不会以原始 HTML 进入结果，杜绝 XSS。
 *   3. 单遍扫描（块级按行、行内按字符），复杂度 O(n)；每次调用只返回字符串，
 *      不做任何 DOM 操作，适合流式渲染时每帧反复调用。
 *   4. 未闭合的围栏代码块按"一直到结尾"处理（流式输出中很常见）。
 */
(function (root) {
  'use strict';

  /* ============================== 0. 基础工具 ============================== */

  var ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

  /** HTML 转义（文本与属性值通用） */
  function escapeHtml(input) {
    if (input === null || input === undefined) return '';
    return String(input).replace(/[&<>"']/g, function (ch) { return ESC_MAP[ch]; });
  }

  function isBlank(line) {
    return line === '' || /^[ \t]*$/.test(line);
  }

  /** 行首空白折算成"列"（tab 展开到 4 的倍数），用于列表缩进判断 */
  function colsOf(ws) {
    var col = 0;
    for (var i = 0; i < ws.length; i++) col += ws.charAt(i) === '\t' ? 4 - (col % 4) : 1;
    return col;
  }

  function indentOf(line) {
    var m = /^[ \t]*/.exec(line);
    return colsOf(m[0]);
  }

  /** 去掉行首最多 cols 列的空白 */
  function dedent(line, cols) {
    var col = 0, i = 0;
    while (i < line.length && col < cols) {
      var ch = line.charAt(i);
      if (ch === ' ') { col++; i++; }
      else if (ch === '\t') { col += 4 - (col % 4); i++; }
      else break;
    }
    return line.slice(i);
  }

  /* ============================== 1. 行内解析 ============================== */

  var SAFE_URL_RE = /^(?:https?:|mailto:)/i;

  /**
   * 链接白名单：只允许 http / https / mailto。
   * 其它协议（javascript:、data:、vbscript: ……）一律返回空串，交由调用方降级成纯文本。
   */
  function sanitizeUrl(raw) {
    var url = String(raw || '').trim();
    if (!url) return '';
    // 去掉控制字符（防止用换行/制表符拆分协议名）
    url = url.replace(/[\u0000-\u001f\u007f]/g, '');
    // 允许 markdown 的 <url> 包裹写法
    if (url.charAt(0) === '<' && url.charAt(url.length - 1) === '>') url = url.slice(1, -1).trim();
    if (!SAFE_URL_RE.test(url)) return '';
    // 含空白的 URL 直接拒绝（浏览器解析行为不可控）
    if (/[\s]/.test(url)) return '';
    return url;
  }

  /** 找行内强调的收尾定界符：跳过成对出现的位置，收尾前不能是空白 */
  function findEmDelim(src, ch, from) {
    var j = from;
    while (j < src.length) {
      j = src.indexOf(ch, j);
      if (j < 0) return -1;
      var before = src.charAt(j - 1);
      var after = src.charAt(j + 1);
      if (before !== ch && after !== ch && before !== ' ' && before !== '\n' && before !== '\t') {
        if (ch === '_') {
          // 下划线收尾要求后面不是字母数字，避免把 snake_case 当成斜体
          if (!/[A-Za-z0-9]/.test(after)) return j;
          j++;
          continue;
        }
        return j;
      }
      j++;
    }
    return -1;
  }

  var INLINE_SPECIAL = '\\`*_[~<&';

  /**
   * 行内解析：单遍字符扫描，输出已转义 HTML。
   * depth 只用于粗体/斜体内部递归，限制层数避免恶意深层嵌套。
   */
  function inlineParse(src, depth) {
    var s = String(src === null || src === undefined ? '' : src);
    var n = s.length;
    var out = [];
    var i = 0;
    var plainStart = 0;
    depth = depth || 0;

    function flushPlain(end) {
      if (end > plainStart) out.push(escapeHtml(s.slice(plainStart, end)));
    }

    while (i < n) {
      var c = s.charAt(i);

      /* --- 数学公式定界符：$...$ / $$...$$ / \(...\) / \[...\] 原样保留交给 KaTeX --- */
      if (c === '$') {
        var mathEnd = -1;
        if (s.charAt(i + 1) === '$') {
          var k2 = s.indexOf('$$', i + 2);
          while (k2 > 0 && s.charAt(k2 - 1) === '\\') k2 = s.indexOf('$$', k2 + 2);
          if (k2 >= i + 2) mathEnd = k2 + 2;
        } else {
          var k = i + 1;
          while (k < n) {
            if (s.charAt(k) === '\\' && k + 1 < n) { k += 2; continue; }
            if (s.charAt(k) === '$' && k > i + 1 && s.charAt(k - 1) !== ' ' && s.charAt(k - 1) !== '\n') { mathEnd = k + 1; break; }
            if (s.charAt(k) === '\n' && s.charAt(k + 1) === '\n') break;
            k++;
          }
        }
        if (mathEnd > i) {
          flushPlain(i);
          out.push(escapeHtml(s.slice(i, mathEnd)));
          i = mathEnd; plainStart = i;
          continue;
        }
      }
      if (c === '\\' && (s.charAt(i + 1) === '(' || s.charAt(i + 1) === '[')) {
        var closeTok = s.charAt(i + 1) === '(' ? '\\)' : '\\]';
        var e2 = s.indexOf(closeTok, i + 2);
        if (e2 > i) {
          flushPlain(i);
          out.push(escapeHtml(s.slice(i, e2 + 2)));
          i = e2 + 2; plainStart = i;
          continue;
        }
      }

      /* --- 反斜杠转义 --- */
      if (c === '\\' && i + 1 < n && '\\`*_{}[]()#+-.!|~<>'.indexOf(s.charAt(i + 1)) >= 0) {
        flushPlain(i);
        out.push(escapeHtml(s.charAt(i + 1)));
        i += 2;
        plainStart = i;
        continue;
      }

      /* --- 行内代码：`...` 与 ``...`` --- */
      if (c === '`') {
        var run = 1;
        while (s.charAt(i + run) === '`') run++;
        var fence = s.substr(i, run);
        var closeAt = s.indexOf(fence, i + run);
        if (closeAt > i + run - 1 && closeAt >= 0) {
          var codeText = s.slice(i + run, closeAt);
          if (codeText.length > 0) {
            flushPlain(i);
            out.push('<code>' + escapeHtml(codeText) + '</code>');
            i = closeAt + run;
            plainStart = i;
            continue;
          }
        }
      }

      /* --- 链接 [text](url) --- */
      if (c === '[') {
        var rb = s.indexOf(']', i + 1);
        if (rb > i && s.charAt(rb + 1) === '(') {
          var rp = s.indexOf(')', rb + 2);
          if (rp > 0) {
            var label = s.slice(i + 1, rb);
            var hrefRaw = s.slice(rb + 2, rp).trim();
            // 去掉可选 title："url \"标题\""
            var href = hrefRaw.replace(/[ \t]+"[^"]*"$/, '').trim();
            var safe = sanitizeUrl(href);
            flushPlain(i);
            if (safe) {
              out.push('<a href="' + escapeHtml(safe) + '" target="_blank" rel="noopener noreferrer">' +
                inlineParse(label, depth + 1) + '</a>');
            } else {
              // 不安全协议：原样降级为纯文本（仍然是转义过的）
              out.push(escapeHtml('[' + label + '](' + hrefRaw + ')'));
            }
            i = rp + 1;
            plainStart = i;
            continue;
          }
        }
      }

      /* --- 粗体 / 斜体 / 删除线 --- */
      if (c === '*' || c === '_') {
        var isBold = s.charAt(i + 1) === c;
        var afterOpen = s.charAt(i + (isBold ? 2 : 1));
        // 开标记后面紧跟空白时不做强调（避免 "a * b" 误判）
        var canOpen = afterOpen !== '' && afterOpen !== ' ' && afterOpen !== '\t' && afterOpen !== '\n';
        if (c === '_' && /[A-Za-z0-9]/.test(s.charAt(i - 1))) canOpen = false;

        if (canOpen && depth < 6) {
          if (isBold) {
            var bend = s.indexOf(c + c, i + 2);
            if (bend > i + 2) {
              flushPlain(i);
              out.push('<strong>' + inlineParse(s.slice(i + 2, bend), depth + 1) + '</strong>');
              i = bend + 2;
              plainStart = i;
              continue;
            }
          } else {
            var eend = findEmDelim(s, c, i + 1);
            if (eend > i + 1) {
              flushPlain(i);
              out.push('<em>' + inlineParse(s.slice(i + 1, eend), depth + 1) + '</em>');
              i = eend + 1;
              plainStart = i;
              continue;
            }
          }
        }
      }

      if (c === '~' && s.charAt(i + 1) === '~') {
        var send = s.indexOf('~~', i + 2);
        if (send > i + 2) {
          flushPlain(i);
          out.push('<del>' + inlineParse(s.slice(i + 2, send), depth + 1) + '</del>');
          i = send + 2;
          plainStart = i;
          continue;
        }
      }

      i++;
    }
    flushPlain(n);
    return out.join('');
  }

  /* ============================== 2. 代码高亮 ============================== */

  var LANG_ALIAS = {
    js: 'js', javascript: 'js', mjs: 'js', cjs: 'js', jsx: 'js', node: 'js',
    ts: 'ts', typescript: 'ts', tsx: 'ts',
    json: 'json', jsonc: 'json', json5: 'json',
    sql: 'sql', mysql: 'sql', pgsql: 'sql', postgresql: 'sql', sqlite: 'sql',
    py: 'python', python: 'python', python3: 'python',
    rs: 'rust', rust: 'rust',
    sh: 'sh', bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh', shellsession: 'sh', terminal: 'sh',
    html: 'html', htm: 'html', xml: 'html', svg: 'html', vue: 'html',
    css: 'css', scss: 'css', sass: 'css', less: 'css'
  };

  function kwSet(words) {
    var set = Object.create(null);
    for (var i = 0; i < words.length; i++) set[words[i]] = 1;
    return set;
  }

  var KW_JS = kwSet(('var let const function return if else for while do switch case default break continue ' +
    'new class extends super this typeof instanceof in of delete void throw try catch finally async await ' +
    'yield import export from as static get set null undefined true false NaN Infinity arguments').split(' '));

  var KW_TS = kwSet(('var let const function return if else for while do switch case default break continue ' +
    'new class extends super this typeof instanceof in of delete void throw try catch finally async await ' +
    'yield import export from as static get set null undefined true false interface type enum implements ' +
    'declare namespace public private protected readonly abstract keyof infer satisfies').split(' '));

  var KW_JSON = kwSet('true false null'.split(' '));

  var KW_PY = kwSet(('and as assert async await break class continue def del elif else except finally for ' +
    'from global if import in is lambda nonlocal not or pass raise return try while with yield None True ' +
    'False self print').split(' '));

  var KW_RS = kwSet(('as async await break const continue crate dyn else enum extern false fn for if impl in ' +
    'let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use ' +
    'where while').split(' '));

  var KW_SQL = kwSet(('select from where group by order having limit offset join inner left right outer full ' +
    'on as and or not null is in like between union all distinct insert into values update set delete create ' +
    'table alter drop index primary key foreign references default case when then else end asc desc exists ' +
    'with count sum avg min max').split(' '));

  var KW_SH = kwSet(('if then else elif fi for while until do done case esac function return exit echo export ' +
    'local readonly source alias cd set unset shift trap test read printf sudo rm mkdir cp mv cat grep sed ' +
    'awk chmod chown curl wget git npm node python').split(' '));

  var CONF = {
    js: { line: ['//'], block: ['/*', '*/'], strings: ['"', "'", '`'], kw: KW_JS },
    ts: { line: ['//'], block: ['/*', '*/'], strings: ['"', "'", '`'], kw: KW_TS },
    json: { line: [], block: [], strings: ['"'], kw: KW_JSON },
    python: { line: ['#'], block: [], strings: ['"', "'"], kw: KW_PY },
    rust: { line: ['//'], block: ['/*', '*/'], strings: ['"', "'"], kw: KW_RS },
    sql: { line: ['--'], block: ['/*', '*/'], strings: ["'", '"'], kw: KW_SQL, ci: true },
    sh: { line: ['#'], block: [], strings: ['"', "'", '`'], kw: KW_SH }
  };

  var OP_CHARS = '+-*/%=<>!&|^~?:@';
  var PUNC_CHARS = '(){}[],;.';

  function isDigit(ch) {
    return ch >= '0' && ch <= '9';
  }
  function isWordStart(ch) {
    return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
  }
  function isWordPart(ch) {
    return isWordStart(ch) || isDigit(ch);
  }
  function tok(cls, text) {
    return '<span class="' + cls + '">' + escapeHtml(text) + '</span>';
  }

  /** 通用 tokenizer：注释 / 字符串 / 数字 / 标识符 / 运算符 / 标点 */
  function tokenizeGeneric(code, cfg) {
    var out = [];
    var n = code.length;
    var i = 0;

    while (i < n) {
      var c = code.charAt(i);

      /* --- 行注释 --- */
      var hitLine = false;
      if (cfg.line) {
        for (var li = 0; li < cfg.line.length; li++) {
          if (code.startsWith(cfg.line[li], i)) {
            var nl = code.indexOf('\n', i);
            var le = nl < 0 ? n : nl;
            out.push(tok('tok-com', code.slice(i, le)));
            i = le;
            hitLine = true;
            break;
          }
        }
        if (hitLine) continue;
      }

      /* --- 块注释 --- */
      if (cfg.block && cfg.block.length === 2 && code.startsWith(cfg.block[0], i)) {
        var bc = code.indexOf(cfg.block[1], i + cfg.block[0].length);
        var be = bc < 0 ? n : bc + cfg.block[1].length;
        out.push(tok('tok-com', code.slice(i, be)));
        i = be;
        continue;
      }

      /* --- 字符串（含三引号、模板串） --- */
      if (cfg.strings && cfg.strings.indexOf(c) >= 0) {
        var q = c;
        var triple = q !== '`' && code.charAt(i + 1) === q && code.charAt(i + 2) === q;
        var st = i;
        var j = i + (triple ? 3 : 1);
        while (j < n) {
          var ch = code.charAt(j);
          if (ch === '\\') { j += 2; continue; }
          if (triple) {
            if (ch === q && code.charAt(j + 1) === q && code.charAt(j + 2) === q) { j += 3; break; }
            j++;
            continue;
          }
          if (ch === q) { j += 1; break; }
          if (ch === '\n' && q !== '`') break; // 普通字符串不跨行
          j++;
        }
        if (j > n) j = n;
        out.push(tok('tok-str', code.slice(st, j)));
        i = j;
        continue;
      }

      /* --- 数字 --- */
      if (isDigit(c) || (c === '.' && isDigit(code.charAt(i + 1)))) {
        var ns = i;
        i++;
        while (i < n) {
          var dch = code.charAt(i);
          if (isDigit(dch) || dch === '.' || dch === '_') { i++; continue; }
          if (dch === 'x' || dch === 'X' || dch === 'o' || dch === 'O' || dch === 'b' || dch === 'B') { i++; continue; }
          if (dch >= 'a' && dch <= 'f') { i++; continue; }
          if (dch >= 'A' && dch <= 'F') { i++; continue; }
          var prev = code.charAt(i - 1);
          if ((dch === '+' || dch === '-') && (prev === 'e' || prev === 'E')) { i++; continue; }
          break;
        }
        out.push(tok('tok-num', code.slice(ns, i)));
        continue;
      }

      /* --- 标识符 / 关键字 / 函数名 --- */
      if (isWordStart(c)) {
        var ws = i;
        i++;
        while (i < n && isWordPart(code.charAt(i))) i++;
        var word = code.slice(ws, i);
        var key = cfg.ci ? word.toLowerCase() : word;
        if (cfg.kw && cfg.kw[key]) {
          out.push(tok('tok-kw', word));
          continue;
        }
        var look = i;
        while (look < n && (code.charAt(look) === ' ' || code.charAt(look) === '\t')) look++;
        if (code.charAt(look) === '(') {
          out.push(tok('tok-fn', word));
          continue;
        }
        out.push(escapeHtml(word));
        continue;
      }

      /* --- $var / @var / %var --- */
      if ((c === '$' || c === '@' || c === '%') && isWordStart(code.charAt(i + 1))) {
        var vs = i;
        i += 2;
        while (i < n && isWordPart(code.charAt(i))) i++;
        out.push(tok('tok-var', code.slice(vs, i)));
        continue;
      }

      /* --- 运算符 --- */
      if (OP_CHARS.indexOf(c) >= 0) {
        var os = i;
        while (i < n && OP_CHARS.indexOf(code.charAt(i)) >= 0) i++;
        out.push(tok('tok-op', code.slice(os, i)));
        continue;
      }

      /* --- 标点 --- */
      if (PUNC_CHARS.indexOf(c) >= 0) {
        out.push(tok('tok-punc', c));
        i++;
        continue;
      }

      /* --- 空白（安全，无需转义）与其它字符 --- */
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
        var wst = i;
        while (i < n && ' \t\n\r'.indexOf(code.charAt(i)) >= 0) i++;
        out.push(code.slice(wst, i));
        continue;
      }
      out.push(escapeHtml(c));
      i++;
    }
    return out.join('');
  }

  /** 单个 HTML 标签的高亮：<tag attr="v"> */
  function tokenizeTag(tagText) {
    var out = [];
    var s = tagText;
    var n = s.length;
    var i = 0;

    out.push(escapeHtml('<'));
    i = 1;

    if (s.charAt(i) === '/') {
      out.push(escapeHtml('/'));
      i++;
    } else if (s.charAt(i) === '!') {
      // <!DOCTYPE html> / <![CDATA[ ... ]]>
      i++;
      var body = s.slice(i);
      if (body.charAt(body.length - 1) === '>') body = body.slice(0, -1);
      out.push(tok('tok-kw', body));
      if (s.charAt(s.length - 1) === '>') out.push(escapeHtml('>'));
      return out.join('');
    }

    // 标签名
    var ns = i;
    while (i < n && !/[\s/>]/.test(s.charAt(i))) i++;
    if (i > ns) out.push(tok('tok-tag', s.slice(ns, i)));

    // 属性列表
    while (i < n) {
      var ch = s.charAt(i);
      if (ch === '>') { out.push(escapeHtml('>')); i++; continue; }
      if (ch === '/') { out.push(tok('tok-punc', '/')); i++; continue; }
      if (ch === '=') { out.push(tok('tok-op', '=')); i++; continue; }
      if (/\s/.test(ch)) {
        var wst = i;
        while (i < n && /\s/.test(s.charAt(i))) i++;
        out.push(s.slice(wst, i));
        continue;
      }
      if (ch === '"' || ch === "'") {
        var q = ch;
        var j = i + 1;
        while (j < n && s.charAt(j) !== q) j++;
        j = Math.min(j + 1, n);
        out.push(tok('tok-str', s.slice(i, j)));
        i = j;
        continue;
      }
      // 属性名 / 无引号属性值
      var ans = i;
      while (i < n && !/[\s=/>]/.test(s.charAt(i))) i++;
      if (i === ans) { out.push(escapeHtml(ch)); i++; continue; }
      out.push(tok('tok-attr', s.slice(ans, i)));
    }
    return out.join('');
  }

  /** HTML 高亮：标签 / 属性 / 注释 / 文本 */
  function tokenizeHtml(code) {
    var out = [];
    var n = code.length;
    var i = 0;
    while (i < n) {
      if (code.startsWith('<!--', i)) {
        var ce = code.indexOf('-->', i + 4);
        ce = ce < 0 ? n : ce + 3;
        out.push(tok('tok-com', code.slice(i, ce)));
        i = ce;
        continue;
      }
      var c = code.charAt(i);
      if (c === '<') {
        var gt = code.indexOf('>', i + 1);
        var end = gt < 0 ? n : gt + 1;
        out.push(tokenizeTag(code.slice(i, end)));
        i = end;
        continue;
      }
      var nt = code.indexOf('<', i);
      var tend = nt < 0 ? n : nt;
      out.push(escapeHtml(code.slice(i, tend)));
      i = tend;
    }
    return out.join('');
  }

  /** CSS 高亮：选择器（tag）/ 属性名（attr）/ 值（num、str）/ 注释 */
  function tokenizeCss(code) {
    var out = [];
    var n = code.length;
    var i = 0;
    var depth = 0; // 大括号深度：0=选择器区，>0=声明区

    while (i < n) {
      var c = code.charAt(i);

      if (code.startsWith('/*', i)) {
        var ce = code.indexOf('*/', i + 2);
        ce = ce < 0 ? n : ce + 2;
        out.push(tok('tok-com', code.slice(i, ce)));
        i = ce;
        continue;
      }

      if (c === '"' || c === "'") {
        var q = c;
        var j = i + 1;
        while (j < n && code.charAt(j) !== q) {
          if (code.charAt(j) === '\\') j++;
          j++;
        }
        j = Math.min(j + 1, n);
        out.push(tok('tok-str', code.slice(i, j)));
        i = j;
        continue;
      }

      if (c === '{') { depth++; out.push(tok('tok-punc', c)); i++; continue; }
      if (c === '}') { depth = Math.max(0, depth - 1); out.push(tok('tok-punc', c)); i++; continue; }

      if (c === '@') {
        var as = i;
        i++;
        while (i < n && (isWordPart(code.charAt(i)) || code.charAt(i) === '-')) i++;
        out.push(tok('tok-kw', code.slice(as, i)));
        continue;
      }

      if (c === '-' && code.charAt(i + 1) === '-') {
        // CSS 变量 --foo
        var cvs = i;
        i += 2;
        while (i < n && (isWordPart(code.charAt(i)) || code.charAt(i) === '-')) i++;
        out.push(tok('tok-var', code.slice(cvs, i)));
        continue;
      }

      if (c === '#') {
        var hs = i;
        i++;
        while (i < n && isWordPart(code.charAt(i))) i++;
        out.push(tok(depth === 0 ? 'tok-tag' : 'tok-num', code.slice(hs, i)));
        continue;
      }

      if (c === '.' && isWordStart(code.charAt(i + 1)) && depth === 0) {
        var cs = i;
        i += 2;
        while (i < n && (isWordPart(code.charAt(i)) || code.charAt(i) === '-')) i++;
        out.push(tok('tok-tag', code.slice(cs, i)));
        continue;
      }

      if (isDigit(c) || (c === '.' && isDigit(code.charAt(i + 1)))) {
        var nums = i;
        i++;
        while (i < n && (isDigit(code.charAt(i)) || code.charAt(i) === '.')) i++;
        // 单位
        while (i < n && /[a-zA-Z%]/.test(code.charAt(i))) i++;
        out.push(tok('tok-num', code.slice(nums, i)));
        continue;
      }

      if (isWordStart(c)) {
        var wss = i;
        i++;
        while (i < n && (isWordPart(code.charAt(i)) || code.charAt(i) === '-')) i++;
        var w = code.slice(wss, i);
        if (depth === 0) {
          // 选择器 / 伪类：:hover、::before 里的标识符
          out.push(tok('tok-tag', w));
        } else {
          var look = i;
          while (look < n && /[ \t]/.test(code.charAt(look))) look++;
          out.push(tok(code.charAt(look) === ':' ? 'tok-attr' : 'tok-var', w));
        }
        continue;
      }

      if (':()[,]>+~*'.indexOf(c) >= 0) {
        out.push(tok('tok-punc', c));
        i++;
        continue;
      }

      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
        var wst = i;
        while (i < n && ' \t\n\r'.indexOf(code.charAt(i)) >= 0) i++;
        out.push(code.slice(wst, i));
        continue;
      }

      out.push(escapeHtml(c));
      i++;
    }
    return out.join('');
  }

  /**
   * 代码高亮入口。
   * @param {string} code 原始代码
   * @param {string} lang 语言名（可带 language- 前缀，大小写不限）
   * @returns {string} 已转义并带 token span 的 HTML；未知语言返回纯转义文本
   */
  function highlight(code, lang) {
    var src = code === null || code === undefined ? '' : String(code);
    var raw = String(lang === null || lang === undefined ? '' : lang).trim().toLowerCase();
    // 取第一个 token，去掉 language- 前缀、{.js} 这类写法
    raw = raw.split(/[\s,]+/)[0] || '';
    raw = raw.replace(/^language-/, '').replace(/^\{\.?/, '').replace(/\}$/, '').replace(/^\./, '');
    var name = LANG_ALIAS[raw] || '';

    if (name === 'html') return tokenizeHtml(src);
    if (name === 'css') return tokenizeCss(src);
    var cfg = CONF[name];
    if (!cfg) return escapeHtml(src);
    return tokenizeGeneric(src, cfg);
  }

  /* ============================== 3. 块级解析 ============================== */

  var FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
  var HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  var HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+([^\n]*?))?[ \t]*$/;
  var QUOTE_RE = /^ {0,3}>/;
  var ITEM_RE = /^([ \t]*)([-+*]|(\d{1,9})[.)])([ \t]+)(.*)$/;
  var TABLE_SEP_RE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

  function matchFence(line) {
    var m = FENCE_RE.exec(line);
    if (!m) return null;
    var mark = m[2];
    // 反引号围栏的 info 里不能再出现反引号
    if (mark.charAt(0) === '`' && m[3].indexOf('`') >= 0) return null;
    var info = m[3].trim();
    var lang = info.split(/[\s{]/)[0] || '';
    return { ch: mark.charAt(0), len: mark.length, lang: lang };
  }

  function isFenceClose(line, fence) {
    var m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (!m) return false;
    var mark = m[1];
    return mark.charAt(0) === fence.ch && mark.length >= fence.len;
  }

  function matchHeading(line) {
    var m = HEADING_RE.exec(line);
    if (!m) return null;
    return { level: m[1].length, text: m[2] === undefined ? '' : m[2] };
  }

  function matchItem(line) {
    var m = ITEM_RE.exec(line);
    if (!m) return null;
    var marker = m[2];
    var ordered = /^\d/.test(marker);
    return {
      indent: colsOf(m[1]),
      ordered: ordered,
      num: ordered ? parseInt(m[3], 10) : 0,
      text: m[5] === undefined ? '' : m[5]
    };
  }

  /** 是否含有未转义的竖线（表格行判定） */
  function hasTablePipe(line) {
    for (var i = 0; i < line.length; i++) {
      var ch = line.charAt(i);
      if (ch === '\\') { i++; continue; }
      if (ch === '|') return true;
    }
    return false;
  }

  function isTableRow(line) {
    if (isBlank(line)) return false;
    if (!hasTablePipe(line)) return false;
    // 分隔行不算数据行
    return true;
  }

  function isTableSep(line) {
    if (!TABLE_SEP_RE.test(line)) return false;
    return line.indexOf('-') >= 0;
  }

  /** 拆分表格行：尊重 \| 转义，去掉首尾空单元 */
  function splitRow(line) {
    var s = line.trim();
    var cells = [];
    var cur = '';
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (ch === '\\' && s.charAt(i + 1) === '|') { cur += '|'; i++; continue; }
      if (ch === '|') { cells.push(cur); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur);
    if (s.charAt(0) === '|') cells.shift();
    if (s.charAt(s.length - 1) === '|') cells.pop();
    return cells.map(function (c) { return c.trim(); });
  }

  function alignOf(cell) {
    var left = cell.charAt(0) === ':';
    var right = cell.charAt(cell.length - 1) === ':';
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return '';
  }

  function alignClass(align) {
    if (align === 'center') return ' class="al-center"';
    if (align === 'right') return ' class="al-right"';
    return '';
  }

  /** 代码块外壳：头部（语言 + 复制按钮）+ pre>code */
  function renderCodeBlock(code, lang) {
    var text = String(code === null || code === undefined ? '' : code);
    // 去掉结尾那一个换行（围栏本身占一行）
    if (text.charAt(text.length - 1) === '\n') text = text.slice(0, -1);
    var rawName = String(lang || '').trim().toLowerCase();
    var shown = rawName || 'text';
    // widget 代码块：交给安全的富媒体渲染器；失败则降级为普通代码块
    if (shown === 'widget' && typeof root.Widgets !== 'undefined' && root.Widgets.renderFromCodeBlock) {
      var widgetHtml = root.Widgets.renderFromCodeBlock(text);
      if (widgetHtml) return widgetHtml;
    }
    var body = highlight(text, shown);
    return '<div class="code-wrap">' +
      '<div class="code-head"><span class="lang">' + escapeHtml(shown) + '</span>' +
      '<button class="copy" type="button" data-copy>复制</button></div>' +
      '<pre class="code" data-lang="' + escapeHtml(shown) + '"><code>' + body + '</code></pre></div>';
  }

  /** 当前行是否开启一个新的块（用于段落/列表的边界判断） */
  function startsBlockAt(lines, idx) {
    var line = lines[idx];
    if (isBlank(line)) return true;
    if (matchFence(line)) return true;
    if (HR_RE.test(line)) return true;
    if (matchHeading(line)) return true;
    if (QUOTE_RE.test(line)) return true;
    if (matchItem(line)) return true;
    if (idx + 1 < lines.length && isTableRow(line) && isTableSep(lines[idx + 1])) return true;
    return false;
  }

  /**
   * 列表解析（支持一层嵌套）。
   * 返回 { html, next }，next 为列表结束后的行号。
   */
  function renderList(lines, start, depth) {
    var first = matchItem(lines[start]);
    var ordered = first.ordered;
    var baseIndent = first.indent;
    var items = [];
    var cur = null;
    var i = start;
    var n = lines.length;

    while (i < n) {
      var line = lines[i];

      if (isBlank(line)) {
        // 空行：后面还有属于本列表的内容才继续
        var j = i + 1;
        while (j < n && isBlank(lines[j])) j++;
        if (j >= n) break;
        var nm = matchItem(lines[j]);
        var ind = indentOf(lines[j]);
        var sameLevel = nm && nm.indent <= baseIndent + 1 && nm.ordered === ordered;
        if ((nm && nm.indent > baseIndent) || ind > baseIndent || sameLevel) {
          if (cur) cur.rest.push('');
          i = j;
          continue;
        }
        break;
      }

      var m = matchItem(line);
      if (m && m.indent <= baseIndent + 1) {
        if (m.ordered !== ordered) break; // 列表类型切换：结束当前列表
        cur = { text: m.text, rest: [], num: m.num };
        items.push(cur);
        i++;
        continue;
      }

      if (cur) {
        var ind2 = indentOf(line);
        if (ind2 > baseIndent) {
          // 续行或嵌套列表：去掉基础缩进后交给子块解析
          cur.rest.push(dedent(line, baseIndent + 2));
          i++;
          continue;
        }
        // 同缩进、非标记行：懒续行（CommonMark 行为），并入本项
        if (matchFence(line) || HR_RE.test(line) || matchHeading(line) || QUOTE_RE.test(line)) break;
        cur.rest.push(line);
        i++;
        continue;
      }
      break;
    }

    var tag = ordered ? 'ol' : 'ul';
    var startAttr = ordered && items.length && items[0].num > 1 ? ' start="' + items[0].num + '"' : '';
    var html = '<' + tag + startAttr + '>';
    for (var k = 0; k < items.length; k++) {
      var it = items[k];
      var inner = inlineParse(it.text, 0);
      if (it.rest.length) {
        inner += renderBlocks(it.rest, { depth: depth + 1, tight: true });
      }
      html += '<li>' + inner + '</li>';
    }
    html += '</' + tag + '>';
    return { html: html, next: i };
  }

  /** 表格渲染 */
  function renderTable(lines, start) {
    var headerCells = splitRow(lines[start]);
    var aligns = splitRow(lines[start + 1]).map(alignOf);
    var i = start + 2;
    var rows = [];
    while (i < lines.length && isTableRow(lines[i]) && !isTableSep(lines[i]) && !isBlank(lines[i])) {
      rows.push(splitRow(lines[i]));
      i++;
    }
    var html = '<table class="md-table"><thead><tr>';
    for (var h = 0; h < headerCells.length; h++) {
      html += '<th' + alignClass(aligns[h]) + '>' + inlineParse(headerCells[h], 0) + '</th>';
    }
    html += '</tr></thead><tbody>';
    for (var r = 0; r < rows.length; r++) {
      html += '<tr>';
      for (var c = 0; c < headerCells.length; c++) {
        var cell = rows[r][c] === undefined ? '' : rows[r][c];
        html += '<td' + alignClass(aligns[c]) + '>' + inlineParse(cell, 0) + '</td>';
      }
      html += '</tr>';
    }
    html += '</tbody></table>';
    return { html: html, next: i };
  }

  /**
   * 块级渲染主循环。
   * opts.depth 用于递归深度保护；opts.tight 为 true 时段落不加 <p>（列表项内部用）。
   */
  function renderBlocks(lines, opts) {
    opts = opts || {};
    var depth = opts.depth || 0;
    var tight = !!opts.tight;
    var out = [];
    var i = 0;
    var n = lines.length;

    while (i < n) {
      var line = lines[i];

      if (isBlank(line)) { i++; continue; }

      // 1. 围栏代码块（``` 或 ~~~，未闭合吃到结尾）
      var fence = matchFence(line);
      if (fence) {
        var buf = [];
        var j = i + 1;
        var closed = false;
        while (j < n) {
          if (isFenceClose(lines[j], fence)) { closed = true; break; }
          buf.push(lines[j]);
          j++;
        }
        out.push(renderCodeBlock(buf.join('\n'), fence.lang));
        i = closed ? j + 1 : n;
        continue;
      }

      // 2. 分隔线（必须在列表之前判断：`- - -` 既是 hr 也像列表）
      if (HR_RE.test(line)) { out.push('<hr>'); i++; continue; }

      // 3. 标题 h1-h6
      var h = matchHeading(line);
      if (h) {
        out.push('<h' + h.level + '>' + inlineParse(h.text, 0) + '</h' + h.level + '>');
        i++;
        continue;
      }

      // 4. 引用
      if (QUOTE_RE.test(line)) {
        var qbuf = [];
        while (i < n) {
          if (QUOTE_RE.test(lines[i])) {
            qbuf.push(lines[i].replace(/^ {0,3}> ?/, ''));
            i++;
            continue;
          }
          // 引用内部空行：后面还有引用就继续
          if (isBlank(lines[i])) {
            var qj = i + 1;
            while (qj < n && isBlank(lines[qj])) qj++;
            if (qj < n && QUOTE_RE.test(lines[qj])) {
              qbuf.push('');
              i = qj;
              continue;
            }
          }
          break;
        }
        out.push('<blockquote>' + renderBlocks(qbuf, { depth: depth + 1 }) + '</blockquote>');
        continue;
      }

      // 5. 表格（表头 + 分隔行）
      if (i + 1 < n && isTableRow(line) && isTableSep(lines[i + 1])) {
        var tb = renderTable(lines, i);
        out.push(tb.html);
        i = tb.next;
        continue;
      }

      // 6. 列表
      var item = matchItem(line);
      if (item) {
        var li = renderList(lines, i, depth);
        out.push(li.html);
        i = li.next;
        continue;
      }

      // 7. 段落：吃到空行或下一个块起始为止
      var pbuf = [line];
      i++;
      while (i < n && !startsBlockAt(lines, i)) {
        pbuf.push(lines[i]);
        i++;
      }
      var phtml = inlineParse(pbuf.join('\n'), 0);
      out.push(tight ? phtml : '<p>' + phtml + '</p>');
    }
    return out.join('');
  }

  /* ============================== 4. 对外 API ============================== */

  var MD = {
    escape: escapeHtml,
    renderInline: function (src) { return inlineParse(src, 0); },
    highlight: highlight,
    render: function (src) {
      if (src === null || src === undefined) return '';
      var text = String(src);
      // 统一换行；去掉行首 BOM
      text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
      var lines = text.split('\n');
      // 末尾空行不影响结构
      return renderBlocks(lines, { depth: 0 });
    }
  };

  root.MD = MD;
})(typeof globalThis !== 'undefined' ? globalThis : this);

if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.MD;
