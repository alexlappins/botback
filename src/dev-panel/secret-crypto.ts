import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

/**
 * AES-256-GCM for secrets at rest (TOTP seeds). Key comes from DEV_TOTP_KEY,
 * falling back to SESSION_SECRET so the panel works without extra env setup —
 * rotating either invalidates existing 2FA enrolments, which is the correct
 * behaviour: a stolen backup of the DB alone can't produce valid codes.
 */
function key(): Buffer {
  const raw = process.env.DEV_TOTP_KEY || process.env.SESSION_SECRET;
  if (!raw) throw new Error('DEV_TOTP_KEY / SESSION_SECRET is not set');
  return createHash('sha256').update(raw).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${enc.toString('base64')}`;
}

export function decryptSecret(wire: string): string {
  const [ivB64, tagB64, dataB64] = wire.split('.');
  const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}
