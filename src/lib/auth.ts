import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url');
const HEADER = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
const mac = (data: string) => createHmac('sha256', config.jwtSecret).update(data).digest();

/** HS256 JWT. Stateless, so minting thousands of evaluation users costs no storage. */
export function signToken(userId: string, ttlS = 24 * 3600): string {
  const now = Math.floor(Date.now() / 1000);
  const body = `${HEADER}.${b64(JSON.stringify({ sub: userId, iat: now, exp: now + ttlS }))}`;
  return `${body}.${b64(mac(body))}`;
}

export function verifyToken(token: string): string | null {
  const parts = token.split('.');
  // Comparing the header byte for byte rules out "alg: none" and algorithm confusion.
  if (parts.length !== 3 || parts[0] !== HEADER) return null;
  if (!safeEqual(Buffer.from(parts[2], 'base64url'), mac(`${parts[0]}.${parts[1]}`))) return null;
  try {
    const { sub, exp } = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    return typeof sub === 'string' && exp > Date.now() / 1000 ? sub : null;
  } catch {
    return null;
  }
}

export function safeEqual(a: Buffer | string, b: Buffer | string): boolean {
  const x = Buffer.from(a as string), y = Buffer.from(b as string);
  return x.length === y.length && timingSafeEqual(x, y);
}

// --- Webhook signatures: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>

export function signWebhook(raw: string | Buffer, t = Math.floor(Date.now() / 1000), secret = config.webhookSecret) {
  const v1 = createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
  return `t=${t},v1=${v1}`;
}

export function verifyWebhook(raw: Buffer, header: string | undefined): 'ok' | 'missing' | 'malformed' | 'expired' | 'mismatch' {
  if (!header) return 'missing';
  let t: number | undefined;
  const sigs: string[] = []; // several v1 values are allowed so a secret can be rotated
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't' && /^\d{1,12}$/.test(v)) t = Number(v);
    if (k === 'v1' && /^[0-9a-f]{64}$/i.test(v)) sigs.push(v.toLowerCase());
  }
  if (t === undefined || !sigs.length) return 'malformed';
  const want = createHmac('sha256', config.webhookSecret).update(`${t}.`).update(raw).digest('hex');
  if (!sigs.some((s) => safeEqual(s, want))) return 'mismatch';
  return Math.abs(Date.now() / 1000 - t) > config.webhookToleranceS ? 'expired' : 'ok';
}
