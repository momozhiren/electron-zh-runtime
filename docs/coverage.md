# Capy 0.13.2 覆盖率实测

测试方式：应用运行中，用 `node scripts/coverage.mjs --preset capy` 逐路由跳转（47 条路由），
统计每个页面 DOM 里剩余的英文文本（不含代码块、含中文的文本、纯数字与日期）。

## 结果

| 页面组 | 剩余需要翻译的英文 |
|---|---|
| 设置：通用 / 外观 / 安全 / 推荐 / 通知 / 快捷键 / 模型 / API / 设备 / 导入 / 指令 / 技能 / 评审 / 项目 / 集成 / 组织（通用/身份/成员/账单/用量）/ 云凭据 / Git / 线程 / 卷 / Setup / 环境变量 | 0 条 |
| 问题状态、审计日志、成员管理 | 0 条（首轮发现 30+ 条，已补齐） |
| 主界面：线程、Issues、Pulls、自动化、Drive、Explore、新建 | 0 条 |
| 外观 → 主题页、Explore 市场 | 只剩主题名 / 插件名 / 作者名（Holy Night、Fuji、Catppuccin、Justin Sun…） |

统计口径说明：首轮巡检（未补词条时，用的是当时比较宽松的过滤口径）共 688 条未翻译；补齐后剩余约 100 条，
其中真正需要翻译的为 0，其余是被排除在外的品牌名、模型名、用户名、日期、按键名。

> 数字口径已更新：`--dump` 与 `scripts/coverage.mjs` 现在直接调页面里的 `window.__appZh.audit()`，
> 跳过区域（代码块、Monaco、终端、Markdown 正文）与引擎完全一致，属性检查覆盖全部 6 个 ARIA/原生属性，
> `@mention` 这类含 `@` 的真实文案也不再被当成邮箱过滤掉。因此上面这个 688 是旧口径的历史数字，
> 新口径下重跑会显著更小。

## 刻意不翻译

1. 品牌与平台名：Capy、Captain、Drive、GitHub、Linear、Slack、Vercel、AWS、GCP、Vault、Cloudflare、
   Sentry、Supabase、PostHog、Notion、Paper、Revyl、Modal、DeepWiki、VS Code
2. 模型名：Particle-1、Claude Opus 5.5、GPT-5.6 Luna 等
3. 账号名、组织名、用户 ID、邮箱、URL、时间日期
4. 键盘按键：Ctrl / Shift / Alt / Tab / 方向键
5. 代码块、终端输出、文件内容、输入框里用户输入的文字（引擎层面硬跳过）

## 数据

- 词典：2369 条（`presets/capy/dict.json`）
- 动态规则：76 条（`presets/capy/rules.json`）
- 引擎代码：`runtime/translator.js`、`runtime/inject.mjs`，无第三方依赖

数字以 `node scripts/count.mjs --preset capy` 的输出为准。

想再收窄那 100 条也可以，把主题名、按键名也进词典即可，只是可读性会变差，默认保持英文。
