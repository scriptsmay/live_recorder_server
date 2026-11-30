const crypto = require('crypto');

const VERSION = 'v1';
const KEY_RE = /^[0-9a-fA-F]{64}$/;

/**
 * 校验主密钥环境变量（SECRET_ENCRYPTION_KEY，必填 64 位 hex）。
 * 不在此处缓存结果——测试与运行时需在 env 变更后重新判定。
 */
function validateMasterKey() {
  const raw = process.env.SECRET_ENCRYPTION_KEY;
  if (!raw || !KEY_RE.test(raw)) {
    return {
      ok: false,
      error: 'SECRET_ENCRYPTION_KEY 未配置或格式非法（需 64 位十六进制）',
    };
  }
  return { ok: true };
}

function requireKey() {
  const result = validateMasterKey();
  if (!result.ok) throw new Error(result.error);
  return Buffer.from(process.env.SECRET_ENCRYPTION_KEY, 'hex');
}

/**
 * AES-256-GCM 加密；返回 `v1:<iv_b64>:<tag_b64>:<ciphertext_b64>`。
 * 缺主密钥时抛错，由调用方 fail-closed。
 */
function encryptSecret(plain) {
  const key = requireKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plain ?? ''), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':');
}

/**
 * 解密；格式错误 / 版本不符 / tag 篡改 / 密钥错误均返回 null，不抛异常。
 */
function decryptSecret(payload) {
  if (typeof payload !== 'string') return null;
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  try {
    const key = requireKey();
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch (_) {
    return null;
  }
}

/** 脱敏：只保留最后 4 位；短于 4 位全部遮蔽。 */
function maskSecret(plain) {
  const s = String(plain ?? '');
  return s.length > 4 ? `****${s.slice(-4)}` : '****';
}

module.exports = { validateMasterKey, encryptSecret, decryptSecret, maskSecret };
