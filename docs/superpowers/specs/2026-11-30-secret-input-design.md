# 设置页安全录入 API Key 设计

日期：2026-11-30

## 意图

用户希望在全局设置页用「脱敏展示 + 编辑图标 → 空输入框 + 保存/取消」的双状态组件管理 LiteLLM API Key，解决当前必须改 `.env` + 重启才能换 key 的痛点。已拍板：B 方案（入库）+ 设置页优先 + 单字段 + 增加加解密模块。

## 现状与约束

- `AI_ANALYSIS_API_KEY` 当前只从环境变量读（`server/config/config.js:28`），`litellm-client.js:12` 明确注释「绝不落库/落日志」，文档中记录了这条安全边界。
- `GET /api/settings` 返回全部 settings 行；`PUT /api/settings` 是全量 upsert；前端 `saveSettings()` 按 `settingGroups` 所有 key 提交全量更新。
- 因此 key 若明文进 settings 表会泄漏给设置页可见用户与数据库备份——加解密模块正是为了消除这两个泄漏面。

## 目标

- 用户无需重启即可在设置页更换 AI 分析 API Key。
- 数据库中只存密文；API 响应只返回脱敏串；前端永不接触完整 key。
- 设置页优先于环境变量；留空 = 不改；环境变量作为首次部署兜底。

## 非目标 / 反目标

- 不把完整 key 写进 `GET /api/settings` 响应、前端日志或数据库明文列。
- 不改 base_url / model 的现有行为。
- 不抽象通用 SecretInput 组件（单字段专用，等第二个密钥字段再抽）。

## 最终方案

### 加解密模块（决定项）

新增 `server/lib/utils/secret-crypto.js`，用 Node 内置 `crypto` 的 **AES-256-GCM**：

- **主密钥来源（按优先级）**：① 环境变量 `SECRET_ENCRYPTION_KEY`（64 位十六进制，手动覆盖，面向自带密钥管理的部署方）→ ② 挂载卷文件（生产为 `/vol1/1000/docker/auto_recorder/config/secret-key`，容器路径 `/app/config/secret-key`，通过现有挂载卷持久化）→ ③ 两者都没有时**首次启动自动生成**（`crypto.randomBytes(32).toString('hex')`）并**原子写入挂载卷文件**（0600 权限），后续启动只读文件。
- **关键约束**：主密钥一旦被用来加密数据，就必须持续可用直到对应密文被清除/重加密；**绝不能每次启动都生成新密钥**（否则数据库中所有密文作废）。自动生成只在「env 空 + 文件不存在」时发生一次。该文件与数据库同等重要，需纳入备份策略（文档写明）。
- 密文格式：`v1:<iv_b64>:<tag_b64>:<ciphertext_b64>`，自带版本号便于将来换算法；换密钥时走「解密旧密文 → 新密钥重加密 → 原子替换」的 rewrap 流程（当前只有一个字段，首个版本先写明「换密钥需重新填 key」的简化策略，自动 rewrap 作为后续可选增强）。
- 导出 `getMasterKey()` / `encryptSecret(plain)` / `decryptSecret(payload)` / `maskSecret(plain)` 四个纯函数（首次调用时懒加载主密钥，缺文件则生成），单测覆盖 round-trip、篡改 tag 解密失败、错误密钥、env 覆盖文件、自动生成只发生一次（模拟多次调用读同一文件）。

### 后端

- `GET /api/settings`：对 `ai_analysis_api_key` 特殊处理——若 settings 表有密文且能解密，返回脱敏串（只露尾 4 位，如 `****abcd`）；未配置返回空串。**绝不返回明文或密文**。
- `PUT /api/settings`（全量）与 `PUT /api/settings/:key`（单项）：`ai_analysis_api_key` 空串 = 不改（保持已有值）；非空串 = 加密后 upsert。前端单独走 `PUT /api/settings/:key`，避免全量保存的脱敏串覆盖真实密文。
- `config.AI_ANALYSIS_API_KEY` 保留为兜底：运行时读取顺序 = 设置页解密值 > env 值 > 空。环境有旧 key 且用户没在页面改过时，行为与现状一致。
- `DanmakuAnalysisService` 从 `DataService.getSetting('ai_analysis_api_key')` 拿密文并解密；解密失败记 warn 并跳过 LLM（fail-closed），不把密文/明文写日志。
- 迁移：无新表、无列变更；只在 settings 表多一个 key。既有 `.env` 的 `AI_ANALYSIS_API_KEY` 不用删，作为兜底保留。

### 前端（单字段专用组件）

- 「智能功能」组新增一个 **非 `SettingDef` 的独立区块**（因为双状态交互与通用设置行不同）：
  - 查看态：`LiteLLM API Key` + 脱敏串（或「未配置」）+ 编辑图标按钮。
  - 编辑态：空输入框（placeholder「留空不改」）+ 保存按钮 + 取消按钮。
  - 保存走 `PUT /api/settings/ai_analysis_api_key`，成功后刷新脱敏展示；取消还原查看态。
- `saveSettings()` 全量提交不受影响：该 key 不进 `settingGroups`，不参与全量 PUT。
- 文案注明「优先于环境变量；留空保存表示不修改；数据库中加密存储」。

### 文档

- `docs/API.md`：settings 接口的脱敏/留空语义、单项 PUT 用法。
- `docs/DB.md`：`ai_analysis_api_key` 密文键、新环境变量 `SECRET_ENCRYPTION_KEY`。
- `docs/ARCHITECTURE.md`：把「api_key 绝不入库」更新为「密文入库、脱敏展示、env 兜底、页面优先」，并写明加解密模块与轮换策略。
- `.env.example`：补 `SECRET_ENCRYPTION_KEY` 示例与 64 位十六进制说明。

## 风险与回滚

- 主密钥文件丢失/轮换 ⇒ 已存密文解不开 ⇒ 设置页重新填一次 key（env 兜底仍可用）；不会泄漏明文。**自动生成只在首次发生，文件必须与数据库一起备份**。
- 加解密模块保证主密钥始终可用（env 或自动生成的持久化文件），因此不再存在「密钥缺失导致 LLM 降级」的情况；仅当环境变量格式非法（非 64 位 hex）时 fail-closed 并报明确错误。
- 回滚：把 settings 表 `ai_analysis_api_key` 行删掉即回落到 env key；无需改代码。

## 工作量估计

- 加 decrypt/encrypt 模块 + 单测：1h
- 后端接口 + 分析服务改读 + 测试：2h
- 前端双状态组件：1.5h
- 文档 + 联调：0.5h
- 合计约 5h（一个完整工作单元）。
