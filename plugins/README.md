# Meilin 插件目录

本目录存放可直接安装的插件代码（`.js` 文件）。

## 安装方法

1. 打开 Meilin 页面
2. 点击右侧边栏的「插件」图标（拼图块）
3. 点击「安装插件」
4. 复制下方插件代码粘贴到代码框，或点击「从文件选择」上传 `.js` 文件
5. 点击「安装」

## 可用插件

### web-search-plugin.js
**Web Search (ModSearch风格)** - 免费网页搜索插件
- 支持多引擎自动故障转移：DuckDuckGo HTML → Bing → Brave Search
- 免费、无需 API Key（DuckDuckGo 和 Bing）
- 模型可直接调用 `web_search` 工具（工作模式下）
- 参数：`query`（必需）、`count`（可选，默认10）、`engine`（可选，auto/duckduckgo/bing/brave）

### 更多插件
欢迎贡献更多插件！

## 插件开发指南

插件格式：
```javascript
({
  name: "插件名称",
  description: "插件描述",
  init: function (api) {
    // api.tools.register({...})  - 注册工具供模型调用
    // api.ui.composerButton({...}) - 添加输入框上方按钮
    // api.ui.messageAction({...})  - 添加消息操作按钮
    // api.on.assistantDone(fn)     - 回复完成钩子
    // api.on.beforeSend(fn)      - 发送前钩子
    // api.on.messageRender(fn)   - 消息渲染钩子
    // api.files.add({...})       - 添加文件到资料库
    // api.toast(msg)             - 显示提示
  }
})
```

详见 `public/plugins.js` 中的 `_api` 定义。