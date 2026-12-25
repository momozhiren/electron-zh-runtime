# electron-zh-runtime

给 **Windows 上的 Electron 桌面应用**做简体中文界面的运行时汉化引擎：不改安装包、不重打包、不写注册表。
附带一份 **Capy Desktop 0.13.x** 的现成词典（1986 条词条 + 39 条动态规则）。

> 卸载顺序：先 `start-app.bat uninstall` + `start-app.bat stop`，再删除这个文件夹——
> 因为安装时会把应用的快捷方式改成指向这里的启动器。

> 非官方社区项目，与任何被汉化的应用厂商无关。只做界面文本替换，不修改、不重新分发被汉化应用的任何代码或资源。

## 效果

界面文案全部由运行时替换，品牌名（Capy、GitHub、Notion…）、模型名和主题名保留英文：

| 设置 · 外观 | 设置 · 快捷键 |
|---|---|
| ![外观设置](docs/screenshots/settings-appearance.png) | ![快捷键](docs/screenshots/settings-shortcuts.png) |

| 组织 · 问题状态（含状态名与「计为」） | 设置 · 导入 |
|---|---|
| ![问题状态](docs/screenshots/settings-issue-states.png) | ![导入](docs/screenshots/settings-import.png) |

---

## 它是什么

```
启动器 → 带 --remote-debugging-port 启动目标应用（只绑 127.0.0.1）
   └─ Node 注入器 → 连 DevTools 协议 → 给每个页面注入翻译引擎
        ├─ 精确词典匹配：只有完整命中词条的字符串才会被替换
        ├─ 动态规则：处理「Edit shortcut for X」「3 分钟前」这类模板句
        ├─ 属性翻译：placeholder / title / aria-label / alt
        └─ MutationObserver：React 重渲染、切页、新窗口都会自动补译
```

**为什么不用改 `app.asar` 那套**：改包会在应用每次更新时被覆盖，还可能触发完整性校验；
运行时注入在应用退出时自然消失，升级后只要重新用启动器打开即可。

**为什么不翻译聊天内容**：引擎只做精确匹配，没命中就保持原文；另外硬性跳过代码块、终端、
代码编辑器、`contenteditable`、Markdown 正文等区域，所以 AI 回复、用户输入、代码永远不会被改。

## 快速开始（以 Capy 为例）

```powershell
# 1. 完全退出目标应用（含托盘图标）
# 2. 用启动器启动（会自动关掉残留实例、带调试端口启动、拉起注入器）
powershell -NoProfile -ExecutionPolicy Bypass -File .\runtime\start-app.ps1 -Preset capy
```

程序路径不用手打：`-App` 留空时从 `presets\capy\preset.json` 的 `app` 字段读（`%LOCALAPPDATA%` 这类环境变量会自动展开），
起始端口也读同一个文件的 `port` 字段；显式传 `-App` 时仍以传入的为准。

**之后照旧双击桌面上的 Capy 图标就行**：启动器每次成功启动后，会把桌面 / 开始菜单 / 任务栏里
**指向该应用 exe 的快捷方式改成经启动器启动**（图标、名字、位置都不变），所以下一次点原来的图标
进的就是汉化版。原目标路径记在 `presets\capy\logs\shortcut-backup.tsv`，随时可以还原：

```powershell
.\runtime\start-app.bat uninstall        # 所有快捷方式还原成直连 exe（变回原版）
.\runtime\start-app.bat install          # 立刻重定向，不等下次启动
```

不想让启动器碰快捷方式就加 `-NoInstall`（始终只影响本次手动启动）。
`start-app.bat shortcut capy` 则是另一种做法：另建一个「Capy Desktop 中文版」快捷方式，原图标不动。

启动器做的事：

0. 先把 Node 准备好（缺了会下载便携版）——下载失败就不动应用；
1. 关掉正在运行的实例（Electron 单实例锁，运行中无法注入；先尝试关闭窗口，`-CloseWaitSeconds` 秒后才强杀）；
2. **从 9229 起找一个空闲端口**，并校验监听该端口的是不是目标应用（Electron 辅助进程持有端口时会向上查父进程）；
   端口被别的程序占着就换下一个，不会把词典注进别人的 Chromium；
3. 带 `--remote-debugging-address=127.0.0.1 --remote-debugging-port=<端口>` 启动，轮询端口，**打不开自动重试**
   （最多 3 次，实测偶发端口残留会失败一次）；
4. 让上一个注入器退出、启动新的，把实际端口写进 `logs/active.json`，10 秒后跑 `--verify` 自检；
   **自检失败（没有任何页面报出可用的引擎，或注入器自己退出了）就不动快捷方式**，把原因写进
   `logs/last-error.txt` 并以非 0 退出；
5. 自检通过后再把应用的快捷方式重定向到本启动器（`-NoInstall` 可关），下次点原图标即可。

停止汉化：`.\runtime\start-app.bat stop [preset]`（或 `node runtime\inject.mjs --stop`）。
应用关掉 30 秒后注入器也会自己退出并清理 pid 文件。

**不需要预先装 Node.js**：启动器会先找系统里的 `node`（PATH、`Program Files\nodejs` 都算，
且版本要 ≥ 22，因为注入器依赖全局 `WebSocket`），没有或太旧就自动下载官方便携包
`node-v26.15.1-win-x64.zip`（约 40 MB，校验 SHA256）解压到 `runtime\node\` 里用；
下载源优先用本仓库的 Release 附件，失败再退回 nodejs.org。
想完全离线：把 zip 放到 `runtime\node\` 或加 `-NodeZip <路径>`，脚本会跳过下载直接解压。
（解压出来的目录已加进 `.gitignore`。）

给别的应用做汉化：把 `-App` 换成目标的 exe，`-Preset` 指向你自己的词典目录即可。

## 目录

| 路径 | 说明 |
|---|---|
| `runtime/inject.mjs` | CDP 注入器：发现页面目标、注入引擎、断线重连、热重载（词典/规则/引擎代码）、`--preset` / `--dump` / `--verify` / `--stop` / `--expect` / `--idle` |
| `runtime/translator.js` | 页面内引擎：词典 + 规则 + 属性 + MutationObserver + `reload()` / `dispose()` / `audit()`（零依赖） |
| `runtime/start-app.ps1` / `.bat` / `.vbs` | 启动器：关旧实例、找空闲端口、校验端口归属、拉起注入器、自检、`stop` 子命令；`.vbs` 是给快捷方式用的无窗口壳（`wscript.exe` 启动，不会闪黑框） |
| `presets/capy/dict.json` | Capy 0.13.x 词典，1986 条，按英文原文大小写精确匹配 |
| `presets/capy/rules.json` | 39 条动态规则，`["正则", "替换模板"]`，模板里的 `$1` 会再用词典译一次 |
| `scripts/coverage.mjs` | 巡检：逐路由统计剩余英文，输出覆盖率报告 + 从未命中的词条（`unused`） |
| `scripts/lint-preset.mjs` | 词典/规则体检：重复 key、未锚定正则、恒等条目、未用捕获组 |
| `scripts/count.mjs` | 输出实测词条数与规则数，用来核对文档数字 |
| `test-translator.mjs` / `test-inject.mjs` / `min-ws.mjs` | 零依赖测试：引擎 50 项断言 + 注入器端到端 30 项断言（`min-ws` 是假冒 CDP 端点） |
| `tests/launcher.test.ps1` | Windows 启动器测试（Windows PowerShell 5.1，无 Pester）：快捷方式重定向/幂等/还原、`-Shortcut`、停止 |
| `SECURITY.md` | 调试端口的安全边界，**用前请读** |
| `docs/how-it-works.md` | 原理、失败模式、被跳过的区域 |
| `docs/coverage.md` | Capy 0.13.2 的实测覆盖率与「故意不翻」清单 |

## 给别的应用/别的语言用

1. 复制 `presets/capy` 成 `presets/yourapp`，改 `preset.json` 的 `app` / `port` / `name`，
   其中 `expect` 用来限定只注入哪些页面 URL（例如 `"^capy://"`）；
2. 用 `node runtime/inject.mjs --preset yourapp --dump`（应用在跑的时候）导出界面上还没翻译的英文 → `presets/yourapp/logs/dom-strings.json`；
   端口默认读 `logs/active.json`（启动器写入的实际端口），也可以显式 `--port`；
3. 在 `dict.json` 里补 `"English": "中文"`，动态句式写进 `rules.json`，改完先 `node scripts/lint-preset.mjs --preset yourapp`；
4. **不用重启**：注入器每 2 秒检查一次 dict / rules / translator 的修改时间和大小，变了就热重载
   —— 先 `dispose()` 掉页面里的旧引擎再注入新的一份，所以**连 `translator.js` 的代码改动也会立刻生效**；
   文件写坏（JSON 错、规则形状不对、引擎语法错）时保留上一份 pack 并记日志。

## 已知限制

- **必须经启动器启动**：这是"不改包"路线的固有代价。首次成功启动后启动器会把应用原有快捷方式
  重定向过来，所以日常双击原图标也能进汉化版；但如果应用更新时重建了自己的快捷方式，需要再跑一次
  `start-app.bat install`。
- **调试端口没有认证**：启动器只绑 `127.0.0.1`，但本机任意进程都能连上来读写该应用页面。
  细节和该注意的事在 [SECURITY.md](SECURITY.md)。
- **覆盖不到主进程**：应用菜单、托盘菜单、原生系统对话框由主进程绘制，不在渲染层。
  需要的话得另做（本项目暂不支持）。
- **日期/数字格式**跟系统区域设置走，不受词典影响。
- **必须是 Electron**（内部是 Chromium 渲染）：Tauri/WebView2 应用需要把调试开关换成
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 之类的等价物。
- **只面向 Windows**，且要求应用能直接以 exe 启动、进程名可识别（Electron 子进程同名）。
  MS Store / Squirrel 包装的应用、需要自定义启动参数的应用不适用：启动器重定向快捷方式时
  会把原参数备份下来用于还原，但不会把它们转发给应用。
- **日志里可能有界面内容**：`logs/verify.json`、`dom-strings.json`、`coverage.json` 是页面文本，
  可能含线程标题、用户名等；提 issue 前先自己看一眼（`verify.json` 默认不再写入页面正文采样，
  需要时加 `--sample`）。

## 许可

代码与词典均为 MIT。被汉化应用的商标、界面文案版权归其各自所有者；本项目不包含、不重新分发
任何应用代码或资源，仅提供运行时文本替换。
