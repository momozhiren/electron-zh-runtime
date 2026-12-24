# Changelog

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
