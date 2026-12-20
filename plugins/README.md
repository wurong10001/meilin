# Meilin 插件目录

本目录存放可直接安装的插件代码（`.js` 文件）。

## 系统插件（强制安装、不可删除）

**本目录（`plugins/*.js` 和 `plugins/*.ts`）下的所有插件都是系统插件**：页面启动时清除/覆盖流程后强制安装并保持启用，用户无法在界面上停用或卸载它们。

- 构建：`npm run build:plugins`（扫描 `plugins/*.js` 与 `plugins/*.ts`，TS 用 esbuild 转译，生成 `public/system-plugins.js`）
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

### web-search-plugin.ts
**Web Search (JS/TS)** - 联网搜索系统插件（AI 工具，不显示按钮）
- 搜索逻辑全部在 `plugins/web-search-plugin.ts`（引擎链、请求构造、响应解析、故障转移），esbuild 转译进 `public/system-plugins.js`
- MoonBit `moonbit/search/` 改为独立命令行工具 `bin/search`，不参与浏览器插件运行
- 网络请求：`public/net-proxy.js` 独立 JS 网络代理（直连优先，失败时回退同源 `/api/net-proxy/` 转发）
- 引擎链：Firecrawl keyless → Keenable keyless → DuckDuckGo HTML，自动故障转移
- AI 工具 `web_search`：聊天模式与工作模式均可调用，参数 `query`（必需）、`count`（可选，默认 10，最大 20）
- 插件运行时扩展：`api.tools.register(toolDef, handler)` 可注册执行函数，由插件自己实现工具逻辑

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