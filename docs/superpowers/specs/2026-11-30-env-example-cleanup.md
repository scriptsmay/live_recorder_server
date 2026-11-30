# .env.example 精简方案（2026-11-30）

## 依据

- 生产 `192.168.31.247:/vol1/1000/docker/auto_recorder/.env` 实测仅设置 39 个键（只取键名，不取值）。
- 代码检索确认：`SEASON_*` 全部有代码默认值（生产靠默认运行）；`AI_ANALYSIS_API_BASE` / `AI_ANALYSIS_MODEL` 生产虽设置但代码不读（死配置）；`AI_API_*` 只被 `scripts/release.js` 使用（生产发版没设过）。
- 密钥项目 Task 1 随后会向 `.env.example` 加 `SECRET_ENCRYPTION_KEY`（必填），两改动先后提交、互不冲突。

## 操作原则

- 只注释「生产半年未设置 + 有安全默认值」的字段，保留注释行说明用途与恢复方式（取消注释即可）。
- 不注释：生产已设置的 39 个键对应的示例（即使个别是死配置，也单独标注「生产设置了但代码不读」而非直接删示例，避免误导）。
- `MESSAGE_GOTIFY_*` 保留在可选区但注释掉（生产只用飞书）；`MESSAGE_ENABLED` 注释掉。
- `SEASON_*` 整段注释掉，段首说明「全部有代码默认值；需要覆盖时取消注释」。
- Browserless 四个参数注释掉（生产用 `REMOTE_BROWSER_WS_ENDPOINT`，不走这些）。
- `POLLING_DOUYIN_COOKIE` / `DOUYIN_TTWID` 注释掉（生产未设）。
- `AI_API_*`（Release Note）段注释掉（生产未设、非运行必需）。
- `AI_ANALYSIS_API_KEY` 上方注释更新为「可留空（env 兜底）；页面配置优先；密钥另需 SECRET_ENCRYPTION_KEY」——该行在密钥项目 Task 1 中随主密钥一起加入。
- `REDIS_PUBLISH_CHANNEL` / `REPLAY_CRON_COUNT` 保留（生产已设，cron 脚本读取）。
- 不改动任何 `.env` 生产文件、不改代码逻辑。
