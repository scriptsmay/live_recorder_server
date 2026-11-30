const KEY = 'a'.repeat(64);
const OTHER_KEY = 'b'.repeat(64);

function withKey(value, fn) {
  const previous = process.env.SECRET_ENCRYPTION_KEY;
  if (value === undefined) delete process.env.SECRET_ENCRYPTION_KEY;
  else process.env.SECRET_ENCRYPTION_KEY = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.SECRET_ENCRYPTION_KEY;
    else process.env.SECRET_ENCRYPTION_KEY = previous;
  }
}

describe('secret-crypto', () => {
  let secretCrypto;

  beforeAll(() => {
    secretCrypto = require('../server/lib/utils/secret-crypto');
  });

  describe('validateMasterKey', () => {
    test('64 位 hex 返回 ok', () => {
      withKey(KEY, () => {
        expect(secretCrypto.validateMasterKey()).toEqual({ ok: true });
      });
    });

    test('缺少环境变量返回 ok=false', () => {
      withKey(undefined, () => {
        const result = secretCrypto.validateMasterKey();
        expect(result.ok).toBe(false);
        expect(result.error).toBeTruthy();
      });
    });

    test('非 64 位 hex 返回 ok=false', () => {
      withKey('not-a-hex-key', () => {
        const result = secretCrypto.validateMasterKey();
        expect(result.ok).toBe(false);
        expect(result.error).toBeTruthy();
      });
    });
  });

  describe('encryptSecret / decryptSecret', () => {
    test('round-trip 还原明文，且密文不含明文', () => {
      withKey(KEY, () => {
        const cipher = secretCrypto.encryptSecret('sk-abcdef123456');
        expect(cipher).not.toContain('sk-abcdef123456');
        expect(secretCrypto.decryptSecret(cipher)).toBe('sk-abcdef123456');
      });
    });

    test('同一明文两次加密结果不同（IV 随机）', () => {
      withKey(KEY, () => {
        const a = secretCrypto.encryptSecret('sk-same');
        const b = secretCrypto.encryptSecret('sk-same');
        expect(a).not.toBe(b);
      });
    });

    test('密文格式为 v1 + 四段', () => {
      withKey(KEY, () => {
        const parts = secretCrypto.encryptSecret('sk-test').split(':');
        expect(parts).toHaveLength(4);
        expect(parts[0]).toBe('v1');
        parts.slice(1).forEach((p) => expect(p.length).toBeGreaterThan(0));
      });
    });

    test('篡改 tag 返回 null，不抛异常', () => {
      withKey(KEY, () => {
        const parts = secretCrypto.encryptSecret('sk-test').split(':');
        const tag = Buffer.from(parts[2], 'base64');
        tag[0] ^= 1;
        parts[2] = tag.toString('base64');
        expect(secretCrypto.decryptSecret(parts.join(':'))).toBeNull();
      });
    });

    test('错误密钥解密返回 null', () => {
      const cipher = withKey(KEY, () => secretCrypto.encryptSecret('sk-test'));
      withKey(OTHER_KEY, () => {
        expect(secretCrypto.decryptSecret(cipher)).toBeNull();
      });
    });

    test('非法版本前缀返回 null', () => {
      withKey(KEY, () => {
        expect(secretCrypto.decryptSecret('v2:aaaa:bbbb:cccc')).toBeNull();
      });
    });

    test('缺少主密钥时加密直接 throw', () => {
      withKey(undefined, () => {
        expect(() => secretCrypto.encryptSecret('sk-test')).toThrow();
      });
    });
  });

  describe('maskSecret', () => {
    test('只露尾 4 位', () => {
      expect(secretCrypto.maskSecret('sk-abcdef123456')).toBe('****3456');
    });

    test('短于 4 位全部遮蔽', () => {
      expect(secretCrypto.maskSecret('abc')).toBe('****');
    });
  });
});
