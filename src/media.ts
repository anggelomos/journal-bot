import { createHmac, timingSafeEqual } from 'node:crypto';

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/amr': 'amr',
};

/** "audio/ogg; codecs=opus" → "audio/ogg" */
export const baseMime = (mime: string) => mime.split(';')[0].trim().toLowerCase();

export function extensionFor(mime: string): string {
  const base = baseMime(mime);
  return EXT[base] ?? (base.split('/')[1]?.replace(/[^a-z0-9]/g, '') || 'bin');
}

/**
 * Short-lived links to stored media, signed with a key derived from the MCP token,
 * so the link works without a header but never reveals the token.
 */
export function createMediaSigner(secret: string, now = () => Date.now()) {
  const key = createHmac('sha256', secret).update('journal-bot media links').digest();
  const sign = (waId: string, exp: number) => createHmac('sha256', key).update(`${waId}.${exp}`).digest('base64url');

  return {
    /** Returns the path + query for a link valid for ttlMs */
    link(waId: string, ttlMs: number): { path: string; expiresAt: Date } {
      const exp = Math.floor((now() + ttlMs) / 1000);
      return {
        path: `/media/${encodeURIComponent(waId)}?exp=${exp}&sig=${sign(waId, exp)}`,
        expiresAt: new Date(exp * 1000),
      };
    },
    verify(waId: string, exp: unknown, sig: unknown): boolean {
      if (typeof exp !== 'string' || typeof sig !== 'string' || !/^\d+$/.test(exp)) return false;
      if (Number(exp) * 1000 < now()) return false;
      const expected = Buffer.from(sign(waId, Number(exp)));
      const given = Buffer.from(sig);
      return given.length === expected.length && timingSafeEqual(given, expected);
    },
  };
}

export type MediaSigner = ReturnType<typeof createMediaSigner>;
