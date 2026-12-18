({
  name: "Web Search (ModSearch风格)",
  description: "基于 modsearch 理念的免费网页搜索插件，支持多引擎自动故障转移：DuckDuckGo HTML、Bing、Brave Search API",
  init: function (api) {
    // 注册搜索工具供模型调用（工作模式）
    api.tools.register({
      type: "function",
      function: {
        name: "web_search",
        description: "搜索网络内容，返回结构化结果（标题、URL、摘要）。支持多引擎自动故障转移：duckduckgo → bing → brave",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "搜索查询词" },
            count: { type: "number", description: "返回结果数量，默认 10，最大 20" },
            engine: { type: "string", description: "搜索引擎：auto(自动故障转移)、duckduckgo、bing、brave", enum: ["auto", "duckduckgo", "bing", "brave"] }
          },
          required: ["query"]
        }
      }
    });

    // 提供给用户点击的按钮（输入框上方）
    api.ui.composerButton({
      id: "web-search-btn",
      label: "🔍 搜索",
      title: "使用 Web Search 插件搜索并将结果插入对话",
      onClick: async function () {
        var query = prompt("请输入搜索关键词：")
        if (!query) return
        api.toast("正在搜索：" + query)
        try {
          // 直接调用内部搜索函数（通过工具调用桥接）
          var toolCall = {
            name: "web_search",
            arguments: JSON.stringify({ query: query, count: 10, engine: "auto" }),
            id: "manual-" + Date.now()
          }
          // 这里需要宿主支持手动触发工具调用，暂时提示用户
          api.toast("请在对话中发送：搜索 " + query)
        } catch (e) {
          api.toast("搜索失败：" + e.message)
        }
      }
    });

    api.toast("Web Search 插件已加载，模型可调用 web_search 工具")
  }
})