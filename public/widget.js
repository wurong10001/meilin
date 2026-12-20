/*!
 * widget.js —— 安全的富媒体组件渲染器（供 meilin 的 AI 回复使用）
 *
 * 设计原则：
 *   1. AI 输出 ```widget 代码块，内容是 JSON 配置；本模块把它渲染成受控组件。
 *   2. 绝不 eval、不插入 <script>、不执行任何 AI 给的代码。
 *   3. 所有文本一律 escape；只允许白名单组件类型与字段。
 *   4. 主题自适应（用 CSS 变量）。
 *
 * 支持的组件类型（type）：
 *   compare  对比表      {title, columns:[..], rows:[[..]], highlights?:[colIdx]}
 *   flow     流程步骤    {title, steps:[{title, desc}]}
 *   chart    柱状图      {title, items:[{label, value}], unit?}
 *   cards    卡片列表    {title, cards:[{title, body, badge?}]}
 *   kpi      指标卡      {title, items:[{label, value, hint?}]}
 *
 * 对外（globalThis.Widgets）：
 *   renderFromCodeBlock(code) -> HTML 字符串（成功）或 null（不是合法 widget）
 *   render(spec)              -> HTML 字符串
 *   enhance(root)             -> 扫描 DOM 里的 .widget-json 占位并就地渲染
 */

(function (root) {
  'use strict';

  function esc(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function num(v, def) {
    var n = Number(v);
    return isFinite(n) ? n : (def || 0);
  }

  function arr(v) { return Array.isArray(v) ? v : []; }

  function wrap(title, body, cls) {
    return '<div class="widget ' + esc(cls || '') + '">' +
      (title ? '<div class="widget-title">' + esc(title) + '</div>' : '') +
      '<div class="widget-body">' + body + '</div></div>';
  }

  /* ---------- 各组件渲染 ---------- */

  function renderCompare(s) {
    var cols = arr(s.columns), rows = arr(s.rows), hi = arr(s.highlights);
    var hset = {};
    hi.forEach(function (x) { hset[Number(x)] = 1; });
    var head = cols.map(function (c) { return '<th>' + esc(c) + '</th>' }).join('');
    var body = rows.map(function (r) {
      var cells = arr(r);
      return '<tr>' + cols.map(function (_, i) {
        var v = cells[i] === undefined ? '' : cells[i];
        return '<td' + (hset[i] ? ' class="w-hl"' : '') + '>' + esc(v) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    return wrap(s.title, '<table class="widget-table"><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table>', 'widget-compare');
  }

  function renderFlow(s) {
    var steps = arr(s.steps);
    var body = steps.map(function (st, i) {
      st = st || {};
      return '<div class="w-step">' +
        '<div class="w-step-num">' + (i + 1) + '</div>' +
        '<div class="w-step-main"><div class="w-step-title">' + esc(st.title) + '</div>' +
        (st.desc ? '<div class="w-step-desc">' + esc(st.desc) + '</div>' : '') + '</div></div>';
    }).join('');
    return wrap(s.title, '<div class="w-flow">' + body + '</div>', 'widget-flow');
  }

  function renderChart(s) {
    var items = arr(s.items);
    var vals = items.map(function (it) { return Math.max(0, num(it && it.value)); });
    var max = Math.max.apply(null, vals.concat([1]));
    var body = items.map(function (it, i) {
      it = it || {};
      var pct = Math.round((vals[i] / max) * 100);
      return '<div class="w-bar-row">' +
        '<div class="w-bar-label">' + esc(it.label) + '</div>' +
        '<div class="w-bar-track"><div class="w-bar-fill" style="width:' + pct + '%"></div></div>' +
        '<div class="w-bar-val">' + esc(it.value) + (s.unit ? esc(s.unit) : '') + '</div></div>';
    }).join('');
    return wrap(s.title, '<div class="w-chart">' + body + '</div>', 'widget-chart');
  }

  function renderCards(s) {
    var cards = arr(s.cards);
    var body = cards.map(function (c) {
      c = c || {};
      return '<div class="w-card">' +
        (c.badge ? '<span class="w-card-badge">' + esc(c.badge) + '</span>' : '') +
        '<div class="w-card-title">' + esc(c.title) + '</div>' +
        (c.body ? '<div class="w-card-body">' + esc(c.body) + '</div>' : '') + '</div>';
    }).join('');
    return wrap(s.title, '<div class="w-cards">' + body + '</div>', 'widget-cards');
  }

  function renderKpi(s) {
    var items = arr(s.items);
    var body = items.map(function (it) {
      it = it || {};
      return '<div class="w-kpi">' +
        '<div class="w-kpi-value">' + esc(it.value) + '</div>' +
        '<div class="w-kpi-label">' + esc(it.label) + '</div>' +
        (it.hint ? '<div class="w-kpi-hint">' + esc(it.hint) + '</div>' : '') + '</div>';
    }).join('');
    return wrap(s.title, '<div class="w-kpis">' + body + '</div>', 'widget-kpi');
  }

  var RENDERERS = {
    compare: renderCompare,
    flow: renderFlow,
    chart: renderChart,
    cards: renderCards,
    kpi: renderKpi
  };

  /** 渲染一个 spec（已解析的对象） */
  function render(spec) {
    if (!spec || typeof spec !== 'object') return '';
    var fn = RENDERERS[String(spec.type || '').toLowerCase()];
    if (!fn) return '';
    try { return fn(spec); } catch (e) { return ''; }
  }

  /** 从 ```widget 代码块内容（JSON 文本）渲染；失败返回 null */
  function renderFromCodeBlock(code) {
    var text = String(code == null ? '' : code).trim();
    if (!text) return null;
    var spec;
    try { spec = JSON.parse(text); } catch (e) { return null; }
    if (!spec || typeof spec !== 'object' || !RENDERERS[String(spec.type || '').toLowerCase()]) return null;
    var html = render(spec);
    return html || null;
  }

  /** 扫描 DOM 中的占位节点（.widget-json），就地渲染 */
  function enhance(scope) {
    var rootEl = scope || document;
    var nodes = rootEl.querySelectorAll('.widget-json');
    Array.prototype.forEach.call(nodes, function (n) {
      if (n.__widgetDone) return;
      var code = n.getAttribute('data-code') || n.textContent || '';
      try { code = JSON.parse(code); } catch (e) {} // data-code 可能是编码后的字符串
      var html = renderFromCodeBlock(code);
      if (html) { n.innerHTML = html; n.__widgetDone = true; }
    });
  }

  var api = {
    render: render,
    renderFromCodeBlock: renderFromCodeBlock,
    enhance: enhance,
    types: Object.keys(RENDERERS),
    version: '1.0.0'
  };
  root.Widgets = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
