import type { PlayerIdentityRecord } from '@/contracts';
import { base64UrlToBytes } from './cryptoPrimitives';
import { isValidPublicPlayerId } from './identityCrypto';
import { encodePkcs8Pem, PEM_PRIVATE_KEY_FOOTER, PEM_PRIVATE_KEY_HEADER } from './pemCodec';

export const BACKUP_MARKER = '# SimMaster Identity Backup';

export function normalizeDisplayName(value: string): string {
  const name = value.trim();
  if (!name || Array.from(name).length > 32 || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new Error('昵称须为 1–32 个字符，不能包含换行或控制字符');
  }
  return name;
}

export function encodeIdentityBackup(
  record: Pick<PlayerIdentityRecord, 'displayName' | 'publicPlayerId' | 'privateKeyB64'>,
): string {
  const name = normalizeDisplayName(record.displayName);
  if (!isValidPublicPlayerId(record.publicPlayerId)) throw new Error('身份 UID 格式无效');
  return [
    BACKUP_MARKER,
    '# DisplayName: ' + name,
    '# UID: ' + record.publicPlayerId,
    encodePkcs8Pem(base64UrlToBytes(record.privateKeyB64)),
  ].join('\n');
}

/** The header is a display hint only. IdentityService verifies the UID against the key before writing. */
export function parseIdentityBackup(text: string) {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  if (lines[0] !== BACKUP_MARKER) throw new Error('缺少 SimMaster 身份备份标识');
  const name = /^# DisplayName: (.+)$/u.exec(lines[1] ?? '')?.[1];
  if (!name || name.trim() !== name) throw new Error('备份中的昵称缺失或格式无效');
  const displayName = normalizeDisplayName(name);
  const headerUid = /^# UID: (.+)$/.exec(lines[2] ?? '')?.[1];
  if (!headerUid || !isValidPublicPlayerId(headerUid)) throw new Error('备份中的 UID 须为 12 位数字，格式为 XXXX-XXXX-XXXX');
  if (lines[3] !== PEM_PRIVATE_KEY_HEADER || lines.at(-1) !== PEM_PRIVATE_KEY_FOOTER ||
      lines.length < 6 || lines.slice(4, -1).some((line) => !/^[A-Za-z0-9+/]+=*$/.test(line))) {
    throw new Error('身份备份须包含一份完整的 PKCS#8 私钥');
  }
  return { displayName, headerUid, privateKeyPem: lines.slice(3).join('\n') };
}
