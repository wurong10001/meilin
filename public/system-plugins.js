/* 自动生成：node scripts/build-system-plugins.mjs —— 请勿手工编辑 */
/* 仓库 plugins/ 目录下的插件 → 系统插件（启动时强制安装，不可停用/卸载） */
(function (root) {
  'use strict'
  root.MEILIN_SYSTEM_PLUGINS = [
  {
    "id": "web-search-plugin",
    "name": "Web Search (ModSearch风格)",
    "desc": "基于 modsearch 理念的免费网页搜索插件，支持多引擎自动故障转移：DuckDuckGo HTML、Bing、Brave Search API",
    "code": "({\n  name: \"Web Search (ModSearch风格)\",\n  description: \"基于 modsearch 理念的免费网页搜索插件，支持多引擎自动故障转移：DuckDuckGo HTML、Bing、Brave Search API\",\n  init: function (api) {\n    // 注册搜索工具供模型调用（工作模式）\n    api.tools.register({\n      type: \"function\",\n      function: {\n        name: \"web_search\",\n        description: \"搜索网络内容，返回结构化结果（标题、URL、摘要）。支持多引擎自动故障转移：duckduckgo → bing → brave\",\n        parameters: {\n          type: \"object\",\n          properties: {\n            query: { type: \"string\", description: \"搜索查询词\" },\n            count: { type: \"number\", description: \"返回结果数量，默认 10，最大 20\" },\n            engine: { type: \"string\", description: \"搜索引擎：auto(自动故障转移)、duckduckgo、bing、brave\", enum: [\"auto\", \"duckduckgo\", \"bing\", \"brave\"] }\n          },\n          required: [\"query\"]\n        }\n      }\n    });\n\n    // 提供给用户点击的按钮（输入框上方）\n    api.ui.composerButton({\n      id: \"web-search-btn\",\n      label: \"🔍 搜索\",\n      title: \"使用 Web Search 插件搜索并将结果插入对话\",\n      onClick: async function () {\n        var query = prompt(\"请输入搜索关键词：\")\n        if (!query) return\n        api.toast(\"正在搜索：\" + query)\n        try {\n          // 直接调用内部搜索函数（通过工具调用桥接）\n          var toolCall = {\n            name: \"web_search\",\n            arguments: JSON.stringify({ query: query, count: 10, engine: \"auto\" }),\n            id: \"manual-\" + Date.now()\n          }\n          // 这里需要宿主支持手动触发工具调用，暂时提示用户\n          api.toast(\"请在对话中发送：搜索 \" + query)\n        } catch (e) {\n          api.toast(\"搜索失败：\" + e.message)\n        }\n      }\n    });\n\n    api.toast(\"Web Search 插件已加载，模型可调用 web_search 工具\")\n  }\n})"
  }
]
})(typeof globalThis !== 'undefined' ? globalThis : this)
