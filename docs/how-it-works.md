# 原理与失败模式

## 为什么能在不改文件的前提下翻译界面

Electron 应用的外壳是 Chromium，界面就是网页：`capy://app/...` 这类自定义协议背后是磁盘上的
HTML/JS chunk。Chromium 自带 DevTools 协议，只要启动时带上 `--remote-debugging-port`（并且只绑
127.0.0.1），我们就能：

1. 用 HTTP 拿页面目标：`http://127.0.0.1:<port>/json/list`
2. 用 WebSocket 连上去，执行 `Runtime.evaluate`（当前页面立刻生效）
3. 执行 `Page.addScriptToEvaluateOnNewDocument`（之后每次导航都自动注入）

注入的脚本只在渲染层做文本替换，不接触主进程、不写文件、不改 `app.asar`。

## 引擎做什么、不做什么

- **只做精确匹配**：整段文本必须和词典 key 完全一致（忽略首尾空白、内部空白折叠）才会替换。
  没命中就是原文，所以聊天正文、模型回复、用户输入天然不会被误伤。
- **动态句式靠规则**：`["^Edit shortcut for (.+)$", "编辑快捷键：$1"]`，捕获组会再用词典译一次，
  于是 `Edit shortcut for New thread` → `编辑快捷键：新建线程`。
- **属性也翻**：`placeholder` / `title` / `aria-label` / `aria-description` / `aria-placeholder` / `alt`
  以及 `input[type=submit|button]` 的 value（受控输入框被 React 用 property 改写、不产生 mutation，
  所以另有 2 秒一次的兜底复查）。
- **可逆**：引擎记住自己写过的每个值（文本 / 属性 / 标题）。`reload()` 先还原再按新词典重译，
  `dispose()` 全部还原并停掉观察者和定时器（`stop` 和热重载都走它）。
- **持续补译**：`MutationObserver` + 少量延时兜底扫描，React 重渲染、切路由、开新面板都会重新翻译。
- **审计接口**：`window.__appZh.audit()` 返回 `{ translated, remaining, used }`，`--dump` 与
  `scripts/coverage.mjs` 都调它，所以工具的「还剩什么」和引擎的跳过规则是同一套口径。
- **硬跳过区域**：`script`/`style`/`code`/`pre`/`kbd`/`samp`/`svg`/`canvas`/`textarea`，
  `contenteditable`，以及 class 命中 `cm-editor`、`monaco-editor`、`xterm`、`prose`、`markdown`、
  `hljs`、`shiki`、`katex`、`mermaid` 的子树；也可以给元素手加 `data-zh-skip`。

## 踩过的两个坑（都在代码里修掉了）

1. **自我触发的死循环**：如果词典里存在 `"X": "X"` 这种恒等条目，把同样的值写回文本节点仍会
   触发 `characterData` 变更，观察者再次翻译 → 无限循环，渲染进程 CPU 打满。现在写入前会比较
   新旧值，且监听器里直接跳过含中文的文本节点。
2. **后台窗口不渲染**：最早用 `requestAnimationFrame` 调度，窗口被遮挡/最小化时 rAF 会被节流甚至
   暂停，翻译就不发生。现在改用 `setTimeout(0)`，并在启动后 0.8s、2.5s 各做一次兜底扫描。

## 端口打不开的情况

Electron 的 DevTools 服务是启动时绑定的：如果上一个实例的端口还没完全释放，新实例可能静默失败
（进程带着 `--remote-debugging-port` 在跑，但端口没有监听）。启动器的处理是：先等旧进程和端口都
释放，再启动；**端口 20 秒内（40 次 × 500ms）没起来就杀掉重试，最多 3 次**（实测第三次基本必成）。

## 已知边界

- 主进程渲染的原生菜单、托盘菜单、系统对话框不在渲染层，覆盖不到。
- Shadow DOM / 跨进程 iframe 里的界面目前进不去（当前 Capy 版本用不到）。
- 调试端口没有认证，安全边界见 [SECURITY.md](../SECURITY.md)。
- 页面内嵌的第三方站点（浏览器标签里的外部网页）不翻译。
- 日期、相对时间、数字格式由 Chromium 的 locale 决定，词典改不了。
- 服务端下发的动态文案（例如插件市场描述）只有进了词典的固定句子会被翻译。
