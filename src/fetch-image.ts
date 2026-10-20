import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp']);

/** Detects the image type from its first bytes, so a wrong or missing mime type doesn't matter */
export function sniffImage(data: Buffer): string | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Checks an image buffer and returns its mime type, or throws a message the agent can act on */
export function checkImage(data: Buffer): string {
  if (data.length === 0) throw new Error('The image is empty');
  if (data.length > MAX_IMAGE_BYTES) throw new Error(`The image is too large (${data.length} bytes, max ${MAX_IMAGE_BYTES})`);
  const mime = sniffImage(data);
  if (!mime || !ALLOWED.has(mime)) throw new Error('Not a JPEG, PNG, or WebP image');
  return mime;
}

/** Decodes plain base64 or a data: URL */
export function decodeBase64Image(input: string): Buffer {
  const base64 = input.trim().replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(base64)) throw new Error('image_base64 is not valid base64');
  return Buffer.from(base64, 'base64');
}

/** True for loopback, private, link-local, CGNAT, and other non-public addresses */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith('ff');
}

export type FetchImageDeps = {
  fetch?: typeof fetch;
  lookup?: (host: string) => Promise<{ address: string }[]>;
  timeoutMs?: number;
};

/**
 * Downloads an image from a public http(s) URL. Refuses hosts that resolve to private addresses
 * (so the agent can't reach the home network), follows up to 3 redirects with the same check, and stops at 16 MB.
 */
export async function fetchImage(url: string, deps: FetchImageDeps = {}): Promise<{ data: Buffer; mimeType: string }> {
  const doFetch = deps.fetch ?? fetch;
  const lookup = deps.lookup ?? ((host: string) => dnsLookup(host, { all: true }));
  const signal = AbortSignal.timeout(deps.timeoutMs ?? 20_000);

  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      throw new Error(`Invalid URL: ${current}`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('Only http and https URLs are allowed');
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(host) ? [{ address: host }] : await lookup(host).catch(() => []);
    if (addresses.length === 0) throw new Error(`Could not resolve ${host}`);
    if (addresses.some((a) => isPrivateAddress(a.address))) throw new Error(`${host} is not a public address`);

    const res = await doFetch(parsed, { redirect: 'manual', signal, headers: { Accept: 'image/*' } });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location')!, parsed).toString();
      continue;
    }
    if (!res.ok) throw new Error(`Download failed with HTTP ${res.status}`);
    const length = Number(res.headers.get('content-length') ?? 0);
    if (length > MAX_IMAGE_BYTES) throw new Error(`The image is too large (${length} bytes, max ${MAX_IMAGE_BYTES})`);

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      size += chunk.length;
      if (size > MAX_IMAGE_BYTES) throw new Error(`The image is too large (max ${MAX_IMAGE_BYTES} bytes)`);
      chunks.push(Buffer.from(chunk));
    }
    const data = Buffer.concat(chunks);
    return { data, mimeType: checkImage(data) };
  }
  throw new Error('Too many redirects');
}
