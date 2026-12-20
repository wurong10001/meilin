# Meilin 插件目录

本目录存放可直接安装的插件代码（`.js` 文件）。

## 系统插件（强制安装、不可删除）

**本目录（`plugins/*.js`）下的所有插件都是系统插件**：页面启动时清除/覆盖流程后强制安装并保持启用，用户无法在界面上停用或卸载它们。

- 构建：`npm run build:plugins`（会扫描 `plugins/*.js` 并生成 `public/system-plugins.js`）
- 运行时：`public/plugins.js` 的 `Plugins.syncSystem()` 每次启动都会把 `MEILIN_SYSTEM_PLUGINS` 写入并强制启用（`system: true`）
- 保护：`Plugins.setEnabled` / `Plugins.uninstall` 对系统插件直接拒绝；插件列表中显示「系统」徽章与锁图标，不提供停用开关和卸载菜单
- 新增插件：在 `plugins/` 放一个 `.js` 文件（导出 `{ name, description, init(api) }`），跑 `npm run build:plugins` 后提交 `public/system-plugins.js` 即可

## 用户插件（界面手动导入）

1. 打开 Meilin 页面
2. 点击侧边栏的「插件」图标
3. 粘贴插件 JS 代码或选择 `.js` 文件
4. 点击「安装」

用户插件可在插件列表中切换启用/停用或卸载。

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