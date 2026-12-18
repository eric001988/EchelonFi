import crypto from 'node:crypto';

const CIPHER_PREFIX = 'v1';
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;

function normalizeMasterKey(rawKey: string): Buffer {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new Error('AES-256-GCM 主密钥不能为空');
  }
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) {
    const hex = trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed;
    return Buffer.from(hex, 'hex');
  }
  return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
}

/**
 * AES-256-GCM 密钥封装器（用于加密存储 API 钱包私钥，严禁明文落库）
 */
export class AesGcmCipher {
  private readonly key: Buffer;

  constructor(masterKey: string) {
    this.key = normalizeMasterKey(masterKey);
  }

  encrypt(plaintext: string): string {
    const iv = crypto.randomBytes(IV_LENGTH_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${CIPHER_PREFIX}:${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
  }

  decrypt(encoded: string): string {
    const parts = encoded.split(':');
    if (parts.length !== 4 || parts[0] !== CIPHER_PREFIX) {
      throw new Error('无效的 AES-256-GCM 密文格式');
    }
    const [, ivB64, tagB64, cipherB64] = parts;
    if (!ivB64 || !tagB64 || !cipherB64) {
      throw new Error('AES-256-GCM 密文分段缺失');
    }

    const iv = Buffer.from(ivB64, 'base64');
    const authTag = Buffer.from(tagB64, 'base64');
    const ciphertext = Buffer.from(cipherB64, 'base64');

    if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES) {
      throw new Error('AES-256-GCM IV 或 AuthTag 长度非法');
    }

    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  }
}
