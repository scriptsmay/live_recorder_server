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

- **主密钥必填，来自环境变量 `SECRET_ENCRYPTION_KEY`**（64 位十六进制 = 32 字节），部署方在上线前生成并写入 `.env`（如 `openssl rand -hex 32`）。`.env.example` 标注为必填；`scripts/check-env.sh` 第 5 节增加该项检查（缺失或格式非法即 `FAIL` 并 `exit 1`），作为上线前门禁。不提供自动生成、不提供文件回退——避免「容器重建导致密钥变化 → 数据库密文全部作废」的事故面。
- 缺失/格式错时：涉及该字段的读写直接失败关闭（设置页报明确错误，分析任务跳过 LLM 并记日志），不静默回退明文或生成临时密钥。
- 密文格式：`v1:<iv_b64>:<tag_b64>:<ciphertext_b64>`，自带版本号便于将来换算法/换密钥。
- 导出 `encryptSecret(plain)` / `decryptSecret(payload)` / `maskSecret(plain)` 三个纯函数 + `validateMasterKey()`（供 check-env 与启动校验复用），单测覆盖 round-trip、篡改 tag 解密失败、错误密钥、非法格式、缺 env。
- 换密钥运维：轮换 `SECRET_ENCRYPTION_KEY` 后旧密文无法解密——文档写明「换密钥 = 设置页重新填一次 key」；不提供自动 rewrap（当前只有一个字段，不值当）。密钥值本身不进数据库、不进日志、不进 API 响应。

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
- `docs/ARCHITECTURE.md`：把「api_key 绝不入库」更新为「密文入库、脱敏展示、env 兜底、页面优先」，并写明加解密模块与轮换策略；同时记录生产 `.env` 中 `AI_ANALYSIS_API_BASE` / `AI_ANALYSIS_MODEL` 为代码不读的死配置（base/model 实际从 settings 表读），发版时可清理。
- `frontend/src/views/Settings.vue:200`：base_url 项 desc 中「API Key 只走环境变量 AI_ANALYSIS_API_KEY，不入库」需同步改为新口径（页面配置优先、env 兜底、密文入库），属 Task 4 范围。
- `.env.example`：补 `SECRET_ENCRYPTION_KEY` 示例与「必填｜64 位 hex｜`openssl rand -hex 32` 生成｜一旦写入不可随意更换（更换需重填页面 key）」说明；与该节其他必填项（DB_*/REDIS_*）并列，不放可选区。
- `scripts/check-env.sh`：第 5 节用 `check_env` 校验非空，再单独校验 64 位 hex 格式（非法按 `FAIL` 计）；不打印密钥值本身。
- `test/env-config.test.js` 或新增 `test/check-env-gate.test.js`：静态断言 `check-env.sh` 的必填清单包含 `SECRET_ENCRYPTION_KEY`（防止以后误删门禁），并断言 `.env.example` 有该项且标注必填。

## 风险与回滚

- 主密钥丢失/轮换 ⇒ 已存密文解不开 ⇒ 设置页重新填一次 key（env 兜底仍可用）；不会泄漏明文。**env 必填不能省**：上线门禁保证部署时已显式写入，杜绝自动生成带来的「密钥悄悄变化」事故。
- 主密钥缺失/非法 ⇒ 启动期校验 + check-env 门禁双重失败关闭（明确报错，不启动/不降级）；格式必须 64 位 hex。
- 回滚：把 settings 表 `ai_analysis_api_key` 行删掉即回落到 env key；无需改代码。

## 工作量估计

- 加 decrypt/encrypt 模块 + 单测：1h
- 后端接口 + 分析服务改读 + 测试：2h
- 前端双状态组件：1.5h
- 文档 + 联调：0.5h
- 合计约 5h（一个完整工作单元）。
