// Token encryption (AES-256-GCM) + signed OAuth state + constant-time compare.
// Env: TOKEN_ENC_KEY = 32 random bytes, base64.  Generate: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
import crypto from 'node:crypto';

const b64u = buf => Buffer.from(buf).toString('base64url');
const unb64u = s => Buffer.from(String(s), 'base64url');

function masterKey() {
  const raw = process.env.TOKEN_ENC_KEY;
  if (!raw) throw new Error('TOKEN_ENC_KEY set nahi hai (32 bytes, base64)');
  const k = Buffer.from(raw, 'base64');
  if (k.length !== 32) throw new Error('TOKEN_ENC_KEY 32 bytes (base64) ka hona chahiye');
  return k;
}

// Format: v1.<iv>.<tag>.<ciphertext>  (sab base64url)
export function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', masterKey(), iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1.${b64u(iv)}.${b64u(c.getAuthTag())}.${b64u(ct)}`;
}

export function decrypt(token) {
  const p = String(token || '').split('.');
  if (p.length !== 4 || p[0] !== 'v1') throw new Error('Encrypted token ka format galat hai');
  const iv = unb64u(p[1]), tag = unb64u(p[2]), ct = unb64u(p[3]);
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Encrypted token ka format galat hai');
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', masterKey(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  } catch (e) {
    if (/TOKEN_ENC_KEY/.test(e.message)) throw e;
    throw new Error('Token decrypt nahi hua (key galat hai ya data badla hua hai)');
  }
}

// Timing-safe string compare (length leak bhi nahi: dono ka sha256 compare hota hai).
export function safeEqual(a, b) {
  const h = s => crypto.createHash('sha256').update(String(s ?? '')).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

// OAuth state: base64url(json).base64url(hmac). HMAC key alag (master key se derive), encryption key reuse nahi hoti.
function stateKey() {
  return crypto.createHmac('sha256', masterKey()).update('oauth-state-v1').digest();
}

export function signState(payload) {
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(crypto.createHmac('sha256', stateKey()).update(body).digest());
  return `${body}.${sig}`;
}

// Returns payload, ya Error with .code = 'bad_state' | 'state_expired'
export function verifyState(state, { maxAgeMs = 10 * 60 * 1000, now = Date.now() } = {}) {
  const bad = () => Object.assign(new Error('State galat hai'), { code: 'bad_state' });
  const p = String(state || '').split('.');
  if (p.length !== 2 || !p[0] || !p[1]) throw bad();
  const expect = crypto.createHmac('sha256', stateKey()).update(p[0]).digest();
  const got = unb64u(p[1]);
  if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) throw bad();
  let payload;
  try { payload = JSON.parse(unb64u(p[0]).toString('utf8')); } catch { throw bad(); }
  if (!payload || typeof payload.ts !== 'number') throw bad();
  if (now - payload.ts > maxAgeMs || payload.ts > now + 60 * 1000) {
    throw Object.assign(new Error('State expire ho gaya'), { code: 'state_expired' });
  }
  return payload;
}
