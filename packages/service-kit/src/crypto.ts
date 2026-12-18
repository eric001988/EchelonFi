import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const VERSION_PREFIX = 'v1';

/**
 * 将主密钥规范化为 32 字节 Buffer：支持 64 位十六进制密钥（可带 0x）或任意口令派生
 */
function deriveAes256Key(masterKey: string): Buffer {
  const trimmed = masterKey.trim();
  if (!trimmed) {
    throw new Error('加密主密钥不能为空');
  }
  const hexCandidate = trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed;
  if (/^[a-fA-F0-9]{64}$/.test(hexCandidate)) {
    return Buffer.from(hexCandidate, 'hex');
  }
  return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
}

/**
 * 使用 AES-256-GCM 加密明文，生成随机 12B IV 与 16B authTag
 * 输出格式：v1:<ivHex>:<authTagHex>:<cipherHex>
 */
export function encryptAes256Gcm(plaintext: string, masterKey: string): string {
  const key = deriveAes256Key(masterKey);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${VERSION_PREFIX}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * 解密 encryptAes256Gcm 生成的密文并校验完整性认证标签
 */
export function decryptAes256Gcm(payload: string, masterKey: string): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION_PREFIX) {
    throw new Error('密文格式无效');
  }
  const [, ivHex, tagHex, cipherHex] = parts;
  if (!ivHex || !tagHex || cipherHex === undefined) {
    throw new Error('密文结构不完整');
  }
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(tagHex, 'hex');
  const ciphertext = Buffer.from(cipherHex, 'hex');

  if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) {
    throw new Error('密文 IV 或 AuthTag 长度非法');
  }

  const key = deriveAes256Key(masterKey);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}
