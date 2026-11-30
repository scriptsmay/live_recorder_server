const express = require('express');
const router = express.Router();
const pool = require('../db/index');
const DataService = require('../services/DataService');
const transcodeQueue = require('../lib/core/TranscodeQueue');
const { validateMasterKey, encryptSecret, decryptSecret, maskSecret } = require('../lib/utils/secret-crypto');

const SECRET_SETTING_KEY = 'ai_analysis_api_key';

/**
 * GET 响应中把该 key 的密文替换为脱敏串（或空串），rows 与 map 两处都要处理。
 */
function maskSecretInResponse(rows, map) {
  const row = rows.find((r) => r.key === SECRET_SETTING_KEY);
  if (!row) return;
  let masked = '';
  if (row.value && validateMasterKey().ok) {
    const plain = decryptSecret(row.value);
    if (plain !== null) masked = maskSecret(plain);
  }
  row.value = masked;
  map[SECRET_SETTING_KEY] = masked;
}

router.get('/settings', async (req, res) => {
  try {
    const { rows, map } = await DataService.getSettings();
    maskSecretInResponse(rows, map);
    res.json({ status: 'ok', data: rows, map });
  } catch (err) {
    console.error('[settings] 查询失败:', err);
    res.status(500).json({ status: 'Error', message: '查询失败' });
  }
});

router.put('/settings/:key', async (req, res) => {
  try {
    const { key } = req.params;
    const { value, clear } = req.body;
    const isSecret = key === SECRET_SETTING_KEY;
    if (isSecret && clear === true) {
      // 显式清除与空值不改写分开：撤销页面 Key 后恢复 AI_ANALYSIS_API_KEY env 兜底。
      // 清除不依赖主密钥，避免主密钥轮换后旧密文无法通过 UI 移除。
      await pool.query('DELETE FROM settings WHERE key = $1', [key]);
      return res.json({ status: 'ok', data: { key, cleared: true, masked: '' } });
    }
    if (isSecret) {
      if (typeof value !== 'string' || !value.trim()) {
        return res.json({ status: 'ok', data: { key, unchanged: true } });
      }
      if (!validateMasterKey().ok) {
        return res.status(400).json({ status: 'Error', message: '主密钥未配置或格式非法，无法保存 API Key' });
      }
    }
    const storedValue = isSecret ? encryptSecret(value) : value;
    const result = await pool.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()
       RETURNING *`,
      [key, storedValue]
    );

    if (key === 'transcode_concurrency') {
      await transcodeQueue.reloadConcurrency();
    }

    if (isSecret) {
      res.json({ status: 'ok', data: { key, masked: maskSecret(value) } });
    } else {
      res.json({ status: 'ok', data: result.rows[0] });
    }
  } catch (err) {
    console.error('[settings] 更新失败:', err);
    res.status(500).json({ status: 'Error', message: '更新失败' });
  }
});

router.put('/settings', async (req, res) => {
  try {
    const updates = req.body;
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      return res.status(400).json({ status: 'Error', message: '请求格式错误' });
    }

    // 脱敏串回写会覆盖真实密文；该 key 只能通过单项 PUT 更新
    const entries = Object.entries(updates).filter(([key]) => key !== SECRET_SETTING_KEY);
    if (entries.length === 0) {
      return res.json({ status: 'ok', data: [] });
    }

    // 构造批量插入的 SQL
    const values = [];
    const placeholders = entries
      .map(([key, value], index) => {
        values.push(key, value);
        return `($${index * 2 + 1}, $${index * 2 + 2})`;
      })
      .join(', ');

    const query = `
      INSERT INTO settings (key, value)
      VALUES ${placeholders}
      ON CONFLICT (key) DO UPDATE SET
        value = EXCLUDED.value,
        updated_at = NOW()
      RETURNING *
    `;

    const result = await pool.query(query, values);

    if (updates.transcode_concurrency !== undefined) {
      await transcodeQueue.reloadConcurrency();
    }

    res.json({ status: 'ok', data: result.rows.filter((r) => r.key !== SECRET_SETTING_KEY) });
  } catch (err) {
    console.error('[settings] 批量更新失败:', err);
    res.status(500).json({ status: 'Error', message: '更新失败' });
  }
});

module.exports = router;
