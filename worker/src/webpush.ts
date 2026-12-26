/**
 * Zero-dependency Web Crypto RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256) Web Push sender.
 * Runs identically in Cloudflare Workers AND Node.js 22+ (for local Cloudflare Tunnel failover).
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const MAX_PUSH_ENDPOINT_LENGTH = 1024;
export const MAX_WEBPUSH_PLAINTEXT_BYTES = 3800;

const ALLOWED_PUSH_HOST_EXACT = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'web.push.apple.com',
  'push.apple.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'notify.windows.com',
]);

const ALLOWED_PUSH_HOST_SUFFIXES = [
  '.push.apple.com',
  '.notify.windows.com',
  '.push.services.mozilla.com',
  '.push.samsungosp.com',
] as const;

const CONTROL_OR_SPACE_RE = /[\s\x00-\x1f\x7f]/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const VALID_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Defense-in-depth SSRF guard: returns true for localhost, private/loopback/link-local/CGNAT
 * IP literals (IPv4 or IPv6), internal domain suffixes, or malformed hostnames.
 */
export function isPrivateOrForbiddenHost(rawHostname: string): boolean {
  if (!rawHostname || CONTROL_OR_SPACE_RE.test(rawHostname)) return true;
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host.endsWith('.')) return true;

  // Reject all IPv6 literals (loopback ::1, ULA fc00::/7, link-local fe80::/10, IPv4-mapped ::ffff:...)
  if (host.includes(':')) return true;

  // Reject localhost and reserved internal/local DNS suffixes
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.lan')
  ) {
    return true;
  }

  // Reject single-label hostnames (no dot) and raw numeric / IPv4 literals (including octal/hex forms)
  if (!host.includes('.')) return true;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) return true;
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*$/.test(host)) return true;

  // Require standard valid multi-label DNS hostname
  if (!VALID_DOMAIN_RE.test(host)) return true;

  return false;
}

/**
 * Validates that a Web Push subscription endpoint is strictly HTTPS on port 443,
 * carries no embedded credentials, passes SSRF/private-host checks, and targets a
 * recognized browser Web Push service (FCM, Apple APNs, Mozilla Autopush, WNS, Samsung).
 */
export function isValidPushEndpoint(endpoint: string): boolean {
  if (
    typeof endpoint !== 'string' ||
    endpoint.length < 16 ||
    endpoint.length > MAX_PUSH_ENDPOINT_LENGTH ||
    CONTROL_OR_SPACE_RE.test(endpoint)
  ) {
    return false;
  }
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (u.port !== '' && u.port !== '443') return false;
    if (!u.pathname || u.pathname.length <= 1) return false;

    const host = u.hostname.toLowerCase();
    if (isPrivateOrForbiddenHost(host)) return false;

    if (ALLOWED_PUSH_HOST_EXACT.has(host)) return true;
    return ALLOWED_PUSH_HOST_SUFFIXES.some(
      (suffix) => host.endsWith(suffix) && host.length > suffix.length,
    );
  } catch {
    return false;
  }
}

/**
 * Validates RFC 8291 subscriber ECDH public key (65-byte uncompressed P-256 point, 0x04 prefix)
 * and 16-byte authentication secret encoded as base64url.
 */
export function isValidPushKeys(p256dh: string, auth: string): boolean {
  if (
    typeof p256dh !== 'string' ||
    typeof auth !== 'string' ||
    p256dh.length < 80 ||
    p256dh.length > 128 ||
    auth.length < 20 ||
    auth.length > 40
  ) {
    return false;
  }
  try {
    const pub = base64UrlDecode(p256dh);
    const sec = base64UrlDecode(auth);
    return pub.length === 65 && pub[0] === 0x04 && sec.length === 16;
  } catch {
    return false;
  }
}

/**
 * Verifies that a base64url subscriber `p256dh` key is a valid point on the NIST P-256 curve
 * via Web Crypto ECDH key import before storing or attempting RFC 8291 encryption.
 */
export async function isImportablePushPublicKey(p256dh: string): Promise<boolean> {
  try {
    const pub = base64UrlDecode(p256dh);
    if (pub.length !== 65 || pub[0] !== 0x04) return false;
    await crypto.subtle.importKey(
      'raw',
      pub,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      [],
    );
    return true;
  } catch {
    return false;
  }
}

export interface PushSubscriptionKeys {
  endpoint: string;
  p256dh: string; // base64url uncompressed P-256 public key (65 bytes)
  auth: string;   // base64url 16-byte auth secret
}

export interface VapidConfig {
  publicKeyB64Url: string;
  privateJwkJson: string;
  subject: string; // e.g. "mailto:alerts@baric.app"
}

export interface WebPushSendResult {
  ok: boolean;
  status: number;
  gone: boolean;
  detail?: string;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(input: string): Uint8Array<ArrayBuffer> {
  if (!input || !BASE64URL_RE.test(input)) {
    throw new Error('Invalid base64url encoding');
  }
  const clean = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (clean.length % 4)) % 4;
  const bin = atob(clean + '='.repeat(padLen));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  const encoded = textEncoder.encode(text);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

async function hmacSha256(
  keyBytes: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}

async function hkdfExtractAndExpand(
  salt: Uint8Array<ArrayBuffer>,
  ikm: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const prk = await hmacSha256(salt, ikm);
  // Single block (length <= 32): T(1) = HMAC-SHA256(PRK, info || 0x01)
  const one = new Uint8Array(new ArrayBuffer(1));
  one[0] = 1;
  const t1 = await hmacSha256(prk, concatBytes(info, one));
  return t1.slice(0, length);
}

/**
 * Encrypts a UTF-8 JSON payload per RFC 8291 (`aes128gcm`) for Web Push endpoints
 * (Apple APNs, Google FCM, Mozilla Autopush).
 */
export async function encryptWebPushPayload(
  plaintext: Uint8Array<ArrayBuffer>,
  uaPublicB64Url: string,
  authSecretB64Url: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublicRaw = base64UrlDecode(uaPublicB64Url);
  const authSecret = base64UrlDecode(authSecretB64Url);
  if (uaPublicRaw.length !== 65 || uaPublicRaw[0] !== 0x04) {
    throw new Error('Invalid subscriber p256dh key length');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid subscriber auth secret length');
  }

  // Import subscriber's P-256 public key for ECDH
  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicRaw,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );

  // Ephemeral application server ECDH P-256 keypair
  const asKeyPair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  )) as CryptoKeyPair;

  const asPublicRaw = new Uint8Array(
    await crypto.subtle.exportKey('raw', asKeyPair.publicKey),
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaPublicKey },
      asKeyPair.privateKey,
      256,
    ),
  );

  // RFC 8291 Section 3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, 32)
  const keyInfo = concatBytes(
    encodeUtf8('WebPush: info\0'),
    uaPublicRaw,
    asPublicRaw,
  );
  const ikm = await hkdfExtractAndExpand(authSecret, sharedSecret, keyInfo, 32);

  // RFC 8188 Section 2.2: derive CEK (16B) and NONCE (12B) from 16-byte random salt
  const salt = new Uint8Array(new ArrayBuffer(16));
  crypto.getRandomValues(salt);

  const cek = await hkdfExtractAndExpand(
    salt,
    ikm,
    encodeUtf8('Content-Encoding: aes128gcm\0'),
    16,
  );
  const nonce = await hkdfExtractAndExpand(
    salt,
    ikm,
    encodeUtf8('Content-Encoding: nonce\0'),
    12,
  );

  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  // Single final record delimiter 0x02 per RFC 8188
  const delim = new Uint8Array(new ArrayBuffer(1));
  delim[0] = 0x02;
  const paddedPlaintext = concatBytes(plaintext, delim);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, paddedPlaintext),
  );

  // Header: salt (16B) || rs (uint32be = 4096) || idlen (1B = 65) || as_public (65B)
  const header = new Uint8Array(new ArrayBuffer(16 + 4 + 1 + 65));
  header.set(salt, 0);
  const view = new DataView(header.buffer);
  view.setUint32(16, 4096, false);
  header[20] = 65;
  header.set(asPublicRaw, 21);

  return concatBytes(header, ciphertext);
}

/**
 * Signs an RFC 8292 VAPID ES256 JWT for the push service origin.
 */
async function buildVapidAuthHeader(
  endpointUrl: string,
  vapid: VapidConfig,
): Promise<string> {
  const origin = new URL(endpointUrl).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const headerB64 = base64UrlEncode(encodeUtf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payloadB64 = base64UrlEncode(
    encodeUtf8(JSON.stringify({ aud: origin, exp, sub: vapid.subject })),
  );
  const signingInput = `${headerB64}.${payloadB64}`;

  const jwk = JSON.parse(vapid.privateJwkJson) as JsonWebKey;
  const signingKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      signingKey,
      encodeUtf8(signingInput),
    ),
  );
  const jwt = `${signingInput}.${base64UrlEncode(sig)}`;
  return `vapid t=${jwt}, k=${vapid.publicKeyB64Url}`;
}

async function readBoundedErrorText(res: Response, maxBytes = 512): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const remaining = maxBytes - total;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        chunks.push(slice);
        total += slice.byteLength;
        if (total >= maxBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    }
  } catch {
    // Ignore read errors on upstream error body
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return textDecoder
    .decode(merged)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, 160);
}

/**
 * Sends a single encrypted Web Push notification to a browser/PWA subscription endpoint.
 */
export async function sendWebPush(
  sub: PushSubscriptionKeys,
  payloadObj: Record<string, unknown>,
  vapid: VapidConfig,
  opts: { ttlSec?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high'; topic?: string } = {},
): Promise<WebPushSendResult> {
  if (!isValidPushEndpoint(sub.endpoint) || !isValidPushKeys(sub.p256dh, sub.auth)) {
    return {
      ok: false,
      status: 0,
      gone: false,
      detail: 'invalid_subscription',
    };
  }

  const plaintext = encodeUtf8(JSON.stringify(payloadObj));
  if (plaintext.byteLength > MAX_WEBPUSH_PLAINTEXT_BYTES) {
    return {
      ok: false,
      status: 0,
      gone: false,
      detail: 'payload_too_large',
    };
  }

  let body: Uint8Array<ArrayBuffer>;
  let authHeader: string;
  try {
    [body, authHeader] = await Promise.all([
      encryptWebPushPayload(plaintext, sub.p256dh, sub.auth),
      buildVapidAuthHeader(sub.endpoint, vapid),
    ]);
  } catch {
    return {
      ok: false,
      status: 0,
      gone: false,
      detail: 'encryption_failed',
    };
  }

  const ttlSec =
    typeof opts.ttlSec === 'number' && Number.isFinite(opts.ttlSec)
      ? Math.max(0, Math.min(2_419_200, Math.floor(opts.ttlSec)))
      : 1800;

  const headers: Record<string, string> = {
    Authorization: authHeader,
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(ttlSec),
    Urgency: opts.urgency ?? 'normal',
  };
  if (opts.topic) {
    const cleanTopic = opts.topic.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    if (cleanTopic) headers.Topic = cleanTopic;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: ctrl.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status, gone: false, detail: 'redirect_rejected' };
    }
    const ok = res.status >= 200 && res.status < 300;
    const gone = res.status === 404 || res.status === 410;
    if (ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: true, status: res.status, gone: false };
    }
    const detail = await readBoundedErrorText(res);
    return { ok: false, status: res.status, gone, detail };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      gone: false,
      detail: isAbort ? 'timeout' : 'network_error',
    };
  } finally {
    clearTimeout(timer);
  }
}
