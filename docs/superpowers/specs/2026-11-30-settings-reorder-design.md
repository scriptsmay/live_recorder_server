# 全局设置页参数重排设计

日期：2026-11-30

## 意图

全局设置页（`/settings`）当前有 7 组 25 项，分组按历史迁移顺序排列，常用的录制/上传/功能总开关被压在后面，「回放设置」只有 1 个参数却独占导航位。用户要求按生产常用程度重排、精简分组，**但保留所有参数**（方案 A）。

## 目标

- 25 个设置项一个不少，API 与后端零改动。
- 常用功能优先：录制 → 上传 → 回放/弹幕分析总开关 → 转码 → 文件清理 → 系统基础。
- 合并「回放设置」单参数组，纠正 `log_retention_days` 归错组的问题。

## 非目标

- 不删参数、不改参数默认值、不改后端接口或数据库。
- 不做折叠交互、不改控件样式（方案 B 未选）。
- 不联动修改用户文档（本次只动前端页面结构与代码注释）。

## 方案

### 考虑过的方案

1. **只重排（选定）**：零功能风险，纯前端结构调整，刷新即见效。
2. **重排 + 高级项折叠**：页面更短但引入新交互，且「高级」划分依赖主观使用习惯——未选。
3. **删掉低频参数**：需同步改后端默认值与文档，无现网使用数据支撑——未选。

### 最终分组（顺序即为左侧导航顺序）

1. **录制与上传**（rose）：downloader、pool_size、delay、auto_upload_grace_seconds、max_upload_limit、watchdog_interval、watchdog_timeout、filtering_threshold、kuaishou_danmaku_enabled（9 项）
   - 录制核心和上传核心合并为一组，常用项排前，巡检类间隔/阈值排后。
2. **智能功能**（emerald）：replay_auto_trigger_enabled、ai_analysis_enabled、ai_analysis_auto_enabled、ai_analysis_notify_enabled、ai_analysis_base_url、ai_analysis_model（6 项）
   - 「回放设置」与「弹幕分析」合并；回放总开关与 AI 总开关置顶。
3. **转码 & HLS**（amber）：原有 6 项不变，顺序不变。
4. **文件管理**（indigo）：log_retention_days（从原文件管理组挪入）+ 原文件管理其余 7 项，组内按「自动清理 / 水位通知」两段排列。
5. **系统设置**（indigo）：webhook_enabled、webhook_url（日志保留挪走后剩 2 项，排最后）。

组内描述文字保持原样，只调整分组归属与顺序；分组图标沿用现有图标库中的 SVG path，避免视觉突变。

## 约束

- `frontend/src/views/Settings.vue` 中 `settingGroups` 是唯一数据源，`saveSettings()` 依赖其所有 key 做全量保存——重排后必须保证 25 个 key 一个不漏，否则保存会把漏掉的键写成空串。
- `dirty` 检测基于 `settingGroups` 顺序生成的快照，重排不影响功能，仅影响首次加载的快照值（页面加载时重建）。
- `tone` 取值限定 `toneMap` 的 5 个键（indigo/rose/sky/amber/emerald）。

## 留给实施者

- 在 `settingGroups` 数组内按最终分组顺序重排 25 个对象；跨组移动 2 个对象（`log_retention_days`、`replay_auto_trigger_enabled` 及弹幕分析 5 项）。
- 更新文件顶部的注释（原写「与 settings.ejs 保持一致」，现已无 settings.ejs）。
- 校验：25 个 key 与重排前完全一致（可脚本 diff）；前端 typecheck、lint、format 通过；无需跑后端测试。
