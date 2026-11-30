# 全局设置页参数重排 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按生产常用程度重排全局设置页的 7 组 25 项参数，合并单参数分组，保留全部参数且后端零改动。

**Architecture:** 唯一数据源是 `frontend/src/views/Settings.vue` 的 `settingGroups` 数组；本次只调整数组内对象的分组归属与顺序（25 个 key 全量保留），顺带修正文件顶部注释。保存逻辑按 `settingGroups.flatMap()` 全量提交，因此 key 集合完整性是唯一必须校验的约束。

**Tech Stack:** Vue 3 + TypeScript + Tailwind CSS v4（前端 SPA）

**Spec:** `docs/superpowers/specs/2026-11-30-settings-reorder-design.md`

## Global Constraints

- 25 个设置项 key 一个不漏、不改名，否则 `saveSettings()` 全量 PUT 会把漏掉的键写成空串。
- 不改后端接口、数据库、默认值；不新增/删除任何 `SettingDef` 对象字段。
- `tone` 仅允许 `indigo` / `rose` / `sky` / `amber` / `emerald`（见 `toneMap`）。
- 不新增依赖；不改控件样式或折叠交互。

## Review Focus

- 重排前后 25 个 key 的集合与出现次数完全一致——用脚本对比 key 列表证明。
- `saveSettings()` 的全量提交不会清空任何参数——key 完整性测试覆盖。
- `isToggle()` 的判定依赖 `options` 恰好为 `true`/`false` 两项——重排后所有布尔项仍渲染为 switcher（typecheck + 人工核对分组定义）。
- 组数从 7 变 5 后，左侧分组导航 `scrollToGroup(index)` 仍指向正确分组——导航遍历的是 `settingGroups` 索引，天然成立，人工刷新页面确认。

---

### Task 1: 重排 settingGroups

**Files:**
- Modify: `frontend/src/views/Settings.vue:1-11`（顶部注释）、`frontend/src/views/Settings.vue:93-359`（`settingGroups` 数组）

**Interfaces:**
- Consumes: 现有 `SettingDef` / `SettingGroup` 类型定义与 `toneMap`（同文件 `:19-49`）。
- Produces: 新的 `settingGroups`（5 组，顺序见下），key 集合与重排前一致；`saveSettings()`、`dirty`、`scrollToGroup` 无需改动。

**目标分组与顺序（组内顺序同列表）：**

1. 录制与上传（rose，9）：`downloader`, `pool_size`, `delay`, `auto_upload_grace_seconds`, `max_upload_limit`, `watchdog_interval`, `watchdog_timeout`, `filtering_threshold`, `kuaishou_danmaku_enabled`
2. 智能功能（emerald，6）：`replay_auto_trigger_enabled`, `ai_analysis_enabled`, `ai_analysis_auto_enabled`, `ai_analysis_notify_enabled`, `ai_analysis_base_url`, `ai_analysis_model`
3. 转码 & HLS（amber，6）：`auto_transcode`, `transcode_delete_originals`, `transcode_concurrency`, `auto_generate_hls`, `hls_segment_duration`, `hls_cleanup_days`
4. 文件管理（indigo，8）：`log_retention_days`, `file_cleanup_enabled`, `file_cleanup_empty_dirs_enabled`, `file_cleanup_retention_days`, `file_cleanup_categories`, `file_cleanup_watermark_warn`, `file_cleanup_watermark_critical`, `file_cleanup_suggestion_notify`
5. 系统设置（indigo，2）：`webhook_enabled`, `webhook_url`

- [ ] **Step 1: 记录重排前的 key 列表作为校验基准**

Run: `cd frontend && node -e "const s=require('fs').readFileSync('src/views/Settings.vue','utf8');console.log([...s.matchAll(/key: '([^']+)'/g)].map(m=>m[1]).join('\n'))" > /tmp/settings-keys-before.txt && wc -l /tmp/settings-keys-before.txt`
Expected: 输出 `25`

- [ ] **Step 2: 实施重排**

在 `frontend/src/views/Settings.vue` 按「目标分组与顺序」重排 `settingGroups` 数组：跨组移动 `log_retention_days`（原文件管理 → 新文件管理首位，实际仍在文件管理组但顺序提前）、`replay_auto_trigger_enabled` 与弹幕分析 5 项（合并为智能功能组）；原「录制设置」与「上传设置」合并为「录制与上传」。每个 `SettingDef` 对象的字段（key/label/desc/type/options/attrs）原样保留，只改所在分组与顺序。新分组图标沿用现有 SVG path（录制与上传用原录制图标，智能功能用原弹幕分析图标，文件管理用原文件管理图标，系统设置不变）。把顶部注释里的「与 settings.ejs 保持一致」改为描述当前分组结构的中性表述。

- [ ] **Step 3: 校验 key 完整性**

Run: `cd frontend && node -e "const s=require('fs').readFileSync('src/views/Settings.vue','utf8');console.log([...s.matchAll(/key: '([^']+)'/g)].map(m=>m[1]).join('\n'))" > /tmp/settings-keys-after.txt && diff /tmp/settings-keys-before.txt /tmp/settings-keys-after.txt || true && sort /tmp/settings-keys-before.txt > /tmp/a && sort /tmp/settings-keys-after.txt > /tmp/b && diff /tmp/a /tmp/b`
Expected: 第一个 diff 有输出（顺序变了），第二个 diff 无输出（集合一致，25 个 key 都在）。

- [ ] **Step 4: 格式化与类型检查**

Run: `cd frontend && npx prettier --write src/views/Settings.vue && npx eslint src/views/Settings.vue && npm run typecheck`
Expected: 全部通过，0 错误。

- [ ] **Step 5: 提交**

```bash
git add frontend/src/views/Settings.vue
git commit -m "refactor(ui): 按常用度重排全局设置分组"
```
