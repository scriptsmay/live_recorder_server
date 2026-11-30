# 设置页安全录入 API Key Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在全局设置页用双状态输入框管理 LiteLLM API Key：数据库只存 AES-256-GCM 密文，API 只返回脱敏串，设置页优先于 env 兜底，主密钥 env 必填且有上线门禁。

**Architecture:** 新增纯函数加密模块 `server/lib/utils/secret-crypto.js`（无新依赖）；settings 路由对单一 key 做脱敏读 + 留空不改的单项写；`DanmakuAnalysisService` 读密文解密，env 值降级为兜底；前端在「智能功能」组加独立双状态区块，不走 `settingGroups` 全量保存；`.env.example` / `check-env.sh` / 静态测试构成主密钥必填门禁。

**Tech Stack:** Node.js CommonJS + Express 5 / PostgreSQL settings 表 / Vue 3 + TS + Tailwind v4 / Jest 30

**Spec:** `docs/superpowers/specs/2026-11-30-secret-input-design.md`

## Global Constraints

- 主密钥 `SECRET_ENCRYPTION_KEY` 必须 64 位十六进制；不自动生成、不落盘、不进日志/API/数据库。
- 密文格式固定 `v1:<iv_b64>:<tag_b64>:<ciphertext_b64>`；AES-256-GCM，Node 内置 crypto，零新依赖。
- `GET /api/settings` 对 `ai_analysis_api_key` 只返回脱敏串（露尾 4 位）或空串，绝不返回明文/密文。
- `PUT /api/settings/:key` 对 `ai_analysis_api_key` 空串 = 不改，非空 = 加密后 upsert；全量 `PUT /api/settings` 收到该 key 时跳过（防止前端脱敏串回写）。
- 运行时读取顺序：settings 表解密值 > env `AI_ANALYSIS_API_KEY` > 空。
- 解密失败 fail-closed：跳过 LLM 并记 warn，不泄漏密文/明文。
- 前端该字段不进 `settingGroups`，不参与 `saveSettings()` 全量 PUT。

## Review Focus

- 主密钥缺失/非法时系统行为——启动与 check-env 都明确报错，不静默降级、不生成临时密钥；对应 Task 1 测试。
- 脱敏串被客户端原样回传到全量 `PUT /api/settings`——必须跳过该 key，不能把 `****abcd` 当新 key 加密覆盖；对应 Task 2 测试。
- `PUT /api/settings/:key` 传空串/空格——必须不改已有值，且不能清空；对应 Task 2 测试。
- 密文被手工篡改（tag 损坏）——解密失败不得泄漏明文或崩溃，分析任务跳过 LLM；对应 Task 1/3 测试。
- 已有部署 `.env` 有 AI key 但页面从未配置——分析行为必须与改动前一致（env 兜底）；对应 Task 3 测试。

---

### Task 1: 加解密模块 + 主密钥门禁

**Files:**
- Create: `server/lib/utils/secret-crypto.js`
- Create: `test/secret-crypto.test.js`
- Modify: `.env.example`
- Modify: `scripts/check-env.sh`
- Create: `test/check-env-gate.test.js`

**Interfaces:**
- Consumes: `process.env.SECRET_ENCRYPTION_KEY`（必填，64 位 hex）。
- Produces: `validateMasterKey()` → `{ ok: boolean, error?: string }`；`encryptSecret(plain)` → string；`decryptSecret(payload)` → string | null；`maskSecret(plain)` → string。供 Task 2/3 使用。

- [ ] **Step 1: 写失败测试（secret-crypto）**

`test/secret-crypto.test.js`，覆盖：round-trip（同 key 加解密一致、密文不含明文）；密文格式为 `v1:` 前缀 4 段；篡改 tag 返回 null；错误 key 解密返回 null；缺 env 时 `validateMasterKey()` 返回 `{ok:false}`；非 64 hex 返回 `{ok:false}`；`maskSecret('sk-abcdef123456')` 返回 `'****3456'`（只露尾 4）。

- [ ] **Step 2: 运行测试确认 RED**

Run: `cd /Users/virola/code/projects/live_recorder_server && npx jest test/secret-crypto.test.js`
Expected: FAIL（Cannot find module '../server/lib/utils/secret-crypto'）。

- [ ] **Step 3: 实现 secret-crypto.js**

`validateMasterKey()` 校验 env 存在且 `/^[0-9a-fA-F]{64}$/`；`encryptSecret` 用 `crypto.randomBytes(12)` IV、`createCipheriv('aes-256-gcm', Buffer.from(key,'hex'), iv)`，拼 `v1:iv_b64:tag_b64:ciphertext_b64`；`decryptSecret` 解析 4 段、版本必须为 v1、用 `timingSafeEqual` 之外正常 GCM 认证（tag 错会抛错，捕获返回 null）；`maskSecret` 只取最后 4 字符前置 `****`。缺/非法 key 时加解密直接 `throw`，由调用方 fail-closed。

- [ ] **Step 4: 运行测试确认 GREEN**

Run: `npx jest test/secret-crypto.test.js`
Expected: PASS。

- [ ] **Step 5: 写失败测试（门禁）**

`test/check-env-gate.test.js`：读 `scripts/check-env.sh` 原文，断言第 5 节 `check_env` 调用含 `"SECRET_ENCRYPTION_KEY"`，且同一节有 64 位 hex 格式校验逻辑；读 `.env.example`，断言存在 `SECRET_ENCRYPTION_KEY=` 且相邻注释含「必填」与「64」字样。

- [ ] **Step 6: 运行测试确认 RED**

Run: `npx jest test/check-env-gate.test.js`
Expected: FAIL（断言不成立）。

- [ ] **Step 7: 实现门禁**

`.env.example` 在必填区（DB_*/REDIS_* 附近）加 `SECRET_ENCRYPTION_KEY=` 与注释（必填、64 位 hex、`openssl rand -hex 32`、更换需重填 key）。`check-env.sh` 第 5 节 `check_env "SECRET_ENCRYPTION_KEY" "API Key 加密主密钥（64 位 hex，必填）"` 之后加格式检查：`[ -n "${SECRET_ENCRYPTION_KEY:-}" ] && [[ ! "$SECRET_ENCRYPTION_KEY" =~ ^[0-9a-fA-F]{64}$ ]] && log_fail "SECRET_ENCRYPTION_KEY — 格式非法（需 64 位 hex）"`。

- [ ] **Step 8: 运行测试确认 GREEN**

Run: `npx jest test/check-env-gate.test.js`
Expected: PASS。

- [ ] **Step 9: lint + 提交**

Run: `npm run lint && npx prettier --check test/secret-crypto.test.js test/check-env-gate.test.js server/lib/utils/secret-crypto.js`

```bash
git add server/lib/utils/secret-crypto.js test/secret-crypto.test.js test/check-env-gate.test.js .env.example scripts/check-env.sh
git commit -m "feat(security): AES-256-GCM 加密模块与主密钥必填门禁"
```

---

### Task 2: settings 路由脱敏读写

**Files:**
- Modify: `server/router/settings.js`
- Modify: `test/settings-env.test.js`（若不存在则新建 `test/settings-secret.test.js`）

**Interfaces:**
- Consumes: `encryptSecret` / `decryptSecret` / `maskSecret` / `validateMasterKey`（Task 1）；`pool`（既有）。
- Produces: `GET /api/settings` 的 `map.ai_analysis_api_key` 为脱敏串或空串；`PUT /api/settings/:key` 对该 key 的留空不改语义。Task 3/4 依赖此契约。

- [ ] **Step 1: 写失败测试**

新建 `test/settings-secret.test.js`（用 jest.mock 模拟 `pool.query`，不连真库）：① GET 返回的 `map.ai_analysis_api_key` 是 `****3456` 形态且不含密文/明文；② 全量 PUT body 含 `ai_analysis_api_key: '****3456'` 时写入 SQL 参数不含该 key；③ 单项 PUT 传空串时不产生 UPDATE/INSERT 参数；④ 单项 PUT 传新值 `sk-new` 时写入参数是 `v1:` 开头的密文且解密后为 `sk-new`；⑤ 无有效主密钥时 GET 该 key 返回空串且不报错。

- [ ] **Step 2: 运行测试确认 RED**

Run: `npx jest test/settings-secret.test.js`
Expected: FAIL（路由尚未特殊处理该 key）。

- [ ] **Step 3: 实现路由处理**

`GET /settings`：查到行后，若 `key === 'ai_analysis_api_key'` 且值非空且 `validateMasterKey().ok`，用 `decryptSecret` 解密后 `maskSecret` 覆盖 `map` 与 `data` 中的 value；解密失败或密钥无效时置空串。注意 `rows` 与 `map` 两处都要脱敏，且不打印日志。`PUT /settings`（全量）：`entries` 过滤掉 `ai_analysis_api_key`。`PUT /settings/:key`：若 key 是该字段，空串/纯空格直接返回 ok 不写库；非空则 `encryptSecret(value)` 后 upsert；主密钥无效时返回 400。

- [ ] **Step 4: 运行测试确认 GREEN**

Run: `npx jest test/settings-secret.test.js`
Expected: PASS。

- [ ] **Step 5: lint + 提交**

Run: `npm run lint && npx jest test/secret-crypto.test.js test/check-env-gate.test.js test/settings-secret.test.js`

```bash
git add server/router/settings.js test/settings-secret.test.js
git commit -m "feat(api): settings 接口脱敏读写 API Key"
```

---

### Task 3: 分析服务改读密文 + env 兜底

**Files:**
- Modify: `server/services/DanmakuAnalysisService.js`（约 `:900-905`）
- Modify: `server/lib/core/llm/litellm-client.js`（顶部注释 `:12`）
- Modify: `test/danmaku-analysis-stats.test.js`

**Interfaces:**
- Consumes: `decryptSecret`（Task 1）；`DataService.getSetting('ai_analysis_api_key')`；`config.AI_ANALYSIS_API_KEY`（env 兜底）。
- Produces: LLM 调用时 apiKey 的取值顺序符合 Global Constraints；解密失败跳过 LLM。

- [ ] **Step 1: 写失败测试**

在分析服务测试中加两例（mock `DataService.getSetting` 与 `llm.completeWithFallback`）：① settings 表有合法密文（测试内用 `encryptSecret('sk-from-page')` 生成）且 env 也设了 `sk-from-env` → `completeWithFallback` 收到 `sk-from-page`；② settings 值为被篡改的密文 → 不调用 `completeWithFallback`，`llm_error` 含「解密失败」字样，且日志不含密文。③ 补充 env 兜底例：settings 值为空 + env 有 key → 使用 env key（行为与改动前一致）。

- [ ] **Step 2: 运行测试确认 RED**

Run: `npx jest test/danmaku-analysis-stats.test.js`
Expected: FAIL（服务仍只读 config env）。

- [ ] **Step 3: 实现读取链**

把 `const apiKey = config.AI_ANALYSIS_API_KEY` 改为：先取 `await DataService.getSetting('ai_analysis_api_key','')`，非空时 `decryptSecret`（失败则记 warn 并走「跳过 LLM」分支）；成功则用解密值；为空则用 `config.AI_ANALYSIS_API_KEY`。更新 `litellm-client.js:12` 注释为「页面密文优先，env 兜底，绝不落日志」。`llm_error` 文案区分「未配置」与「解密失败」。

- [ ] **Step 4: 运行测试确认 GREEN**

Run: `npx jest test/danmaku-analysis-stats.test.js`
Expected: PASS。

- [ ] **Step 5: lint + 提交**

Run: `npm run lint && npx jest test/danmaku-analysis-stats.test.js test/settings-secret.test.js`

```bash
git add server/services/DanmakuAnalysisService.js server/lib/core/llm/litellm-client.js test/danmaku-analysis-stats.test.js
git commit -m "feat(analysis): AI Key 页面配置优先、env 兜底"
```

---

### Task 4: 前端双状态输入框

**Files:**
- Modify: `frontend/src/views/Settings.vue`（「智能功能」组内，独立于 `settingGroups`）
- Test: 前端无单测框架，验证靠 `npm run typecheck` + `npm run build` + 人工刷新

**Interfaces:**
- Consumes: `GET /api/settings` 的 `map.ai_analysis_api_key` 脱敏值（Task 2）；`PUT /api/settings/ai_analysis_api_key`（Task 2）。
- Produces: 设置页双状态 UI；不向 `settingGroups` 加 key。

- [ ] **Step 1: 在 `Settings.vue` 实现独立区块**

在「智能功能」分组渲染中，紧跟 `group.items` 的 v-for 之后加 `v-if="group.title === '智能功能'"` 的专用区块：
  - 状态 `secretEditing` / `secretDraft` / `secretMasked`；`fetchSettings()` 后从 `settingsMap.ai_analysis_api_key` 初始化 `secretMasked`。
  - 查看态：文案 `LiteLLM API Key` + `<span>{{ secretMasked || '未配置' }}</span>` + 编辑图标按钮（进入编辑态）。
  - 编辑态：空 `<input type="password">`（placeholder「留空则不修改」）+ 保存按钮 + 取消按钮；保存调用 `apiPut('/api/settings/ai_analysis_api_key', { value: secretDraft })`，成功后刷新 `GET /api/settings` 的脱敏值并退出编辑态；取消直接退出。
  - 说明文案：「优先于环境变量；留空保存表示不修改；数据库中加密存储」。
  - 同步把 base_url 设置项 desc 里「API Key 只走环境变量 AI_ANALYSIS_API_KEY，不入库」改成新口径（页面配置优先、env 兜底、密文入库）。
  - 错误处理：请求失败 toast.error，保持编辑态不清空输入。

- [ ] **Step 2: 校验不参与全量保存**

确认 `settingGroups` 中没有 `ai_analysis_api_key` key；`saveSettings()` 的 `allKeys` 不含该键。

Run: `cd frontend && node -e "const s=require('fs').readFileSync('src/views/Settings.vue','utf8');if(s.includes(\"key: 'ai_analysis_api_key'\"))process.exit(1)"`
Expected: exit 0（该 key 不在 settingGroups 中）。

- [ ] **Step 3: 格式化、类型检查、构建**

Run: `cd frontend && npx prettier --write src/views/Settings.vue && npx eslint src/views/Settings.vue && npm run typecheck && npm run build`
Expected: 全部通过。

- [ ] **Step 4: 提交**

```bash
git add frontend/src/views/Settings.vue
git commit -m "feat(ui): 设置页双状态输入框管理 LiteLLM API Key"
```

---

### Task 5: 文档同步 + 全量回归

**Files:**
- Modify: `docs/API.md`、`docs/DB.md`、`docs/ARCHITECTURE.md`（均只写技术中立事实，不写个人/环境上下文）
- Test: 全量回归

**Interfaces:** 无新增代码接口。

- [ ] **Step 1: 更新文档**

`docs/DB.md`：settings 表加 `ai_analysis_api_key`（密文）说明；`AI_ANALYSIS_API_KEY` 从「只走 env」改为「env 兜底，页面优先」；补 `SECRET_ENCRYPTION_KEY` 必填条目（64 hex、不轮换/轮换需重填）。`docs/ARCHITECTURE.md` §AI 分析段同步改口径并写明 AES-256-GCM 模块与脱敏读/留空不改语义。`docs/API.md` settings 段补 GET 脱敏、单项 PUT 空串语义、全量 PUT 跳过该键。

- [ ] **Step 2: 全量回归**

Run: `npm run lint && npx prettier --check 'server/**/*.js' 'test/**/*.js' 'frontend/src/views/Settings.vue' && npm test && cd frontend && npm run typecheck && npm run build`
Expected: lint 0、prettier 干净、98+ suites 全绿、typecheck 与 build 通过。

- [ ] **Step 3: 提交**

```bash
git add docs/API.md docs/DB.md docs/ARCHITECTURE.md
git commit -m "docs: API Key 加密存储与设置页管理说明"
```
