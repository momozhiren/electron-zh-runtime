# Changelog

## v0.2.3 (2026-12-26)

合并 dsh 巡检补丁（`capy-zh-addendum.json`），词典 2007 → 2369 条、规则 39 → 76 条：

- 页面标题（`… | Capy`）、Issues 筛选 aria-label、日期/时间/时长（`Dec 26, 2026`、`1:24 PM`、`5m 48s`）、
  计数与 Token（`17 skills`、`153.5K of 400K token budget used, 38%`、`106.1M tokens`）、
  线程活动（`Paired device · …`、`Image #1`、`Machine, …, worktree`、`Copy …`、`Loading …`）等动态文案；
- 修正 `touches?` 规则写法为 `touch(?:es)?`，`1 touch` 现在能翻译；
- 词典补 51 个品牌/模型名恒等条目，避免宽规则误伤。

另外修了本机启动器：`D:\capy\汉化\start-capy-zh.ps1` 原来写死 9229 且不校验占用，9229 被占用时三次重试全失败；
现在会从 9229 起找空闲端口、校验监听端口的是不是 Capy、停止旧注入器改用 `logs/stop.request`、
自检失败时写明确日志（`verification failed`）。

## v0.2.2 (2026-12-26)

- 补 Capy 0.14.0「新版本说明」弹窗文案（词典 +12 → 2007 条）：`Docks for your own machines, and Office file previews`、`On paid plans, run cloud threads on your own machines with Docker, or any provider through your own script`、`Office file previews`、`Read .docx files as pages, .pptx decks as slides, and .xlsx workbooks with their formatting and charts`、`A stronger agent for long threads`、`On a Claude subscription, long threads keep more of their earlier work through compaction and recover instead of stopping`、`Settling is your choice`、`Threads settle on their own only if you turn it on...`（含带 `**Unsettle**` 的整句与拆开的两段）、`Unsettle`、`Got it`、`All releases`

## v0.2.1 (2026-12-26)

- 补「新建拉取请求」弹窗与 GitHub 登录文案（词典 +9 → 1995 条）：`Open a pull request from a repository branch`、`Sign in with GitHub`、`Capy lists your repositories and opens pull requests as you`、`Create pull request`、`Head branch`、`Title`、`Pull request title`、`Describe the changes`、`Create as draft`

## v0.2.0 (2026-12-25)

审阅清单（P0–P2）整改。

- **快捷方式安装幂等、卸载完整**（P0-1）：新增 `Find-LauncherShortcuts`，已重定向过就不再新建；
  备份改成 JSON（`shortcut-backup.json`），记录 target / args / workingDirectory / icon / windowStyle /
  description 与 `createdByTool`；`uninstall` 只还原仍指向本启动器的快捷方式、不复活用户已删除的图标、
  删除本工具创建的兜底快捷方式、失败项保留以便重试；兼容读取旧的 `shortcut-backup.tsv`。
- **ps1 纯 ASCII**（P0-2）：`中文版` 等名字移到 `preset.json` 的 `shortcutSuffix`，脚本不再含非 ASCII 字面量；
  测试里加了 ASCII 检查。
- **协作式停止 + `dispose()`**（P0-3）：`translator.js` 新增 `dispose()`（断开 observer、清定时器与监听、
  还原文本/属性/标题、删掉 `window.__appZh`）；`--stop` 与启动器 `-Stop` 改写 `logs/stop.request`，
  注入器在主循环里认领后 dispose 全部页面再退出；不再直接对 pid 发信号（保留 `--force` 强杀）；
  启动器停止不再需要 Node。
- **自检真正生效**（P0-4）：`--verify` 汇总 `ok` 与 `errors()`，没有任何可用页面时退出码 1；
  `attach` / 热重载检查 `Runtime.evaluate` 的 `exceptionDetails`；启动器在 10 秒后最多验 3 次，
  通过才重定向快捷方式，失败写 `logs/last-error.txt` 并以 1 退出。
- **`-Shortcut` 修好**（P1-5）：先解析并校验 `$App` 再建图标（IconLocation 不再是 `,0`），
  参数带 `-NoInstall`，支持 `-ShortcutDir`，失败返回非 0。
- **端口/状态持久化**（P1-6）：启动器写 `logs/active.json`（port / preset / app / injectorPid / startedAt）；
  `inject.mjs` 新增 `--preset`，端口默认取 active.json → `APP_ZH_PORT` → 9229；`coverage.mjs` 同样读取。
- **translator 热重载**（P1-7）：任何 pack 变化都走「dispose → 替换 new-document 脚本 → 重新注入」，
  引擎代码改动对已打开的页面立即生效；`loadPack` 用 `vm.Script` 预检语法，坏文件保留旧包。
- **形状/规则校验**（P1-8）：`rules.json` 每项必须是编译得过的 `[regex, template]`，字典值必须是非空字符串；
  页面侧 `buildRules` / `buildMap` 同样做防御性过滤并记入 `__appZhErrors`。
- **还原边界**（P1-9）：`document.title` 也记录并还原、纳入 audit；属性/输入值记录改成「最近一次写入」；
  `reload()` 清空 `usedKeys`。
- **防重入**（P2-12）：引擎跳过自己刚写过的值，宽规则不再在重复扫描时追加。
- **coverage 口径**（P2-13）：不再按 `^\d` 过滤（`3 files`、`2 hours ago` 会出现在报告里），
  兜底扫描补上 submit/button 的 value。
- **`expect` 生效**（P2-14）：`preset.json` 的 `expect`（Capy 为 `^capy://`）限制注入的页面，
  coverage 用同一规则选页；不匹配的 WARN 只在状态变化时记一次。
- **lint 与词典**（P2-15）：lint 扫描原始文本检测完全重复的 key，并对首尾空白告警；
  词典里 `"Everyone at "` 的尾随空格已去除。
- **启动器细节**（P2-16）：先准备 Node 再关应用；端口释放等待只在端口属于目标应用时进行；
  `-CloseWaitSeconds`（默认 8）可调优雅关闭等待；致命错误写 `logs/last-error.txt`。
- **verify 默认不含正文采样**（P2-17），需要时 `--sample`；SECURITY/README 说明日志可能含界面内容。
- **测试**：translator 50 项、injector 30 项、新增 `tests/launcher.test.ps1`（Windows PowerShell 5.1，25 项）；
  CI 增加 `windows-latest` job、测试文件语法检查与 README 计数一致性检查。

## v0.1.9 (2026-12-25)

补上运行状态区的四处文案：

- 切换模型状态行 `Switched to Particle-1 · Capy credits unavailable`：规则 `^Switched to (.+) · (.+)$` → `已切换到 $1 · $2`（`$2` 再查词典，模型名保持英文）；另加 `^Switched to (.+)$`、`^Switched provider to (.+)$`
- 徽标 `1 running, 1 waiting` / `2 running` / `1 waiting`：规则 `^(\d+) running, (\d+) waiting$`、`^(\d+) running$`、`^(\d+) waiting$`
- `Waiting on …` 三态：`^Waiting on checks for #(\d+)$` → `等待 #$1 的检查`、`^Waiting on (\d+) operations? \(([^)]+)\)$` → `等待 $1 个操作（$2）`、兜底 `^Waiting on (.+)$` → `等待：$1`
- 词典 +5：`Capy credits unavailable`、`Capy credits cannot fund this turn, so the organization's out-of-usage setting picked a free model`、`Switched to another model`、`Switched to Capy credits`、`Waiting on crew`
- 词典 1986 条、规则 39 条；文档与仓库描述同步。

## v0.1.8 (2026-12-24)

- **快捷方式不再闪终端窗口**：新增 `runtime/start-app.vbs`，重定向后的快捷方式和 `shortcut` 子命令生成的快捷方式现在指向 `wscript.exe` + 这个 vbs 壳。`powershell.exe` 是控制台程序，`-WindowStyle Hidden` 只能事后隐藏，所以每次双击都会闪一下黑框；`wscript.exe` 是 GUI 程序，不会。

## v0.1.7 (2026-12-24)

从干净克隆 + 真实 Electron 应用上跑了一遍，修掉两个会让新用户困惑的点：

- `runtime/inject.mjs`：`dict.json` / `rules.json` 校验形状，`null`、数组这类「能解析但结构不对」的文件会被拒绝并保留上一份词典（之前数组会被当成 0 条词条，界面直接全部退回英文）。
- `runtime/inject.mjs`：日志同时输出到控制台，手工运行 `node runtime/inject.mjs` 时能看到 attached / pack changed / app unreachable 等状态（之前什么都不打印，连不上也静默退出）。
- 测试：`test-inject.mjs` 18 → 22 项断言（错误形状、控制台输出）。

## v0.1.6 (2026-12-24)

- **点原快捷方式也进汉化版**：启动器成功启动后，把桌面 / 开始菜单 / 任务栏里**指向目标应用 exe 的快捷方式**改成经启动器启动（图标与名字不变，IconLocation 仍是原 exe），原始目标记录在 `presets/<preset>/logs/shortcut-backup.tsv`；`start-app.bat uninstall` 一键还原，`install` 立即重定向，`-NoInstall` 可完全跳过；一个现成快捷方式都没有时会在桌面新建一个。
- `-ShortcutDir` 可指定要处理的快捷方式目录（测试用）；`start-app.bat shortcut` 仍保留为「另建一个中文版图标」。

## v0.1.5 (2026-12-24)

第二批优化：工具链口径统一 + 日常使用摩擦。

- **一套跳过口径**：`runtime/translator.js` 新增 `window.__appZh.audit()`，返回
  `{ translated, remaining, used }`，`remaining` 走引擎自己的 `skipped()`；
  `inject.mjs --dump` 与 `scripts/coverage.mjs` 都调它，不再各自维护一份只会漏的
  `SCRIPT/STYLE/CODE/PRE` 标签表。导出的待翻译清单里不再混着 Monaco、终端、Markdown 正文。
- **属性检查补齐**：dump / 覆盖率从 4 个属性扩到引擎的 6 个（补 `aria-description`、`aria-placeholder`）。
- **覆盖率不再误杀 `@`**：`coverage.mjs` 只过滤完整邮箱形态（`user@example.com`），
  `@mention`、`Invite by @handle` 这类真实文案会留在报告里；`preset.json` 的 `keep` 数组也会被读取。
- **未使用词条审计**：`logs/coverage.json` 新增 `unused` 字段，列出这些路由上从没命中过的词条。
- **启动器读 `preset.json`**：`-App` / `-Port` 可以不传，改从 preset 的 `app`（环境变量会展开）
  与 `port` 读；显式传入仍优先；缺文件或缺字段时给出明确报错。
  `start-app.bat` 支持 `start-app.bat capy`、`start-app.bat` 无参数，以及 `shortcut [preset]`
  ——在桌面创建「<preset.name> 中文版」快捷方式（`.ps1 -Shortcut`）。
- **命中缓存**：未命中过的字符串会记进 miss 缓存，React 重渲染不再反复跑全部正则；
  `reload()` 与 `setDict()` 会清空缓存。`stats.ruleChecks` 可用来验证。
- **INPUT 值兜底**：受控 `input[type=submit|button]` 被 React 改写回英文后，2 秒一次的兜底复查会补回中文。
- **attach 超时**：调试 socket 既不 open 也不 error 时不再永久占住 target id；8 秒超时（`APP_ZH_ATTACH_TIMEOUT` 可调）
  后放弃并重试。
- 新增 `scripts/lint-preset.mjs`（重复 key / 未锚定正则 / 恒等条目 / 未用捕获组 / 宽松 `(.+)` 提示）、
  `scripts/count.mjs`（实测条数）、`package.json`、`.github/workflows/test.yml`、`SECURITY.md`。
- 文档数字同步为实测值：词典 1981 条、规则 30 条。
- 测试：`test-translator.mjs` 23 → 36 项断言，`test-inject.mjs` 17 → 18 项断言。

## v0.1.4 (2026-12-24)

- `presets/capy`：补侧边栏文件夹菜单与「在 X 中新建线程」等文案，词典 1977 → 1981 条

## v0.1.3 (2026-12-24)

代码审阅修复（5 个问题）：

- `runtime/start-app.ps1`：调试端口不再写死 9229，改为从 9229 起找空闲端口并校验监听进程归属目标应用；
  端口被其他程序占用时换端口重试，不再把词典注入外部 Chromium
- `runtime/inject.mjs`：词典 / 规则 / 引擎支持热重载（按 mtime+size 监听、原子替换 pack、
  撤换 `addScriptToEvaluateOnNewDocument` 再注册、页面侧 `reload()` 先还原再重译）；
  新增 `--stop`、`--expect <正则>`、`--idle <n>`；连续无法连接调式端口时自动退出并清理 pid 文件
- `runtime/inject.mjs`：启动时校验 Node 主版本 ≥ 22（依赖全局 `WebSocket`），低于该版本直接报错
- `runtime/start-app.ps1`：`Ensure-Node` 同样检查 Node 版本，太旧则走便携版下载
- `runtime/translator.js`：新增 `reload()` 与 `revertAll()`（WeakMap 记录本引擎写过的值，只还原仍等于该值的节点）；
  长度上限只作用于正则规则，词典精确命中不再受 160 字符限制；`walk()` 异常写入 `window.__appZhErrors` 便于排查
- `runtime/start-app.bat`：新增 `stop` 子命令
- 新增零依赖测试 `test-translator.mjs`（23 项断言）、`test-inject.mjs`（17 项断言）与 `min-ws.mjs`

## v0.1.2 (2026-12-24)

- `runtime/start-app.ps1`：**零依赖启动** —— 系统有 `node` 就直接用；没有就自动下载便携版
  Node v26.15.1（win-x64，约 40 MB）到 `runtime\node\` 并校验 SHA256，下载源优先本仓库的
  Release 附件、失败退回 nodejs.org；支持 `-NodeZip <路径>` 或预先放好 zip 完全离线使用
- 本 Release 同时挂出 `node-v26.15.1-win-x64.zip` 作为备用下载源（不进 git 历史）
- `README` 补充 Node 自动供给说明，`.gitignore` 忽略 `runtime/node/`

## v0.1.1 (2026-12-24)

- `presets/capy/dict.json`：+12 条，覆盖免费版地区限制弹窗（`Free version isn't available in your region`、
  `with ads isn't available in your region,`、`paid or pick another model` 等被拆成多段渲染的碎片）
- `presets/capy/dict.json`：补充 5 条模型不可用提示（`Try again later or pick another model`、
  `Check the endpoint or pick another model`、`Reconnect it or pick another model`、
  `Update the key or pick another model`、`The thread stays there unless you pick another model`）
- `presets/capy/rules.json`：+1 条 `^Use paid (.+)$ → 使用付费的 $1`
- 词典 1965 → 1977 条，规则 28 → 29 条

## v0.1.0 (2026-12-24)

- 首个版本
- `runtime/translator.js`：词典精确匹配 + 动态规则 + 属性翻译 + MutationObserver，
  硬跳过代码块 / 终端 / 编辑器 / 用户输入
- `runtime/inject.mjs`：DevTools 协议注入器，断线重连，`--dump` / `--verify`
- `runtime/start-app.ps1` / `.bat`：启动器，端口占用自动重试 3 次，启动后自检
- `presets/capy`：Capy Desktop 0.13.2 词典 1965 条 + 28 条规则 + 47 条路由巡检清单
- `scripts/coverage.mjs`：逐路由统计剩余英文
- `docs/`：原理、踩坑记录、实测覆盖率、界面截图
