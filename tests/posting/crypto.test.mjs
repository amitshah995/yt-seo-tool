import { KEY_B64 } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { encrypt, decrypt, signState, verifyState, safeEqual } from '../../api/_lib/crypto.js';

const withKey = (k, fn) => { const old = process.env.TOKEN_ENC_KEY; if (k === undefined) delete process.env.TOKEN_ENC_KEY; else process.env.TOKEN_ENC_KEY = k; try { return fn(); } finally { process.env.TOKEN_ENC_KEY = old; } };

test('encrypt/decrypt roundtrip (unicode), random IV, v1 format', () => {
  const t = '1//0g-refresh-token-अहमद-✓';
  const a = encrypt(t), b = encrypt(t);
  assert.notEqual(a, b);
  assert.match(a, /^v1\.[\w-]+\.[\w-]+\.[\w-]*$/);
  assert.equal(a.split('.').length, 4);
  assert.equal(decrypt(a), t);
  assert.ok(!a.includes('refresh-token'));
});

test('tampering with iv/tag/ciphertext/version is detected', () => {
  const p = encrypt('secret-token').split('.');
  const flip = s => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
  for (const i of [1, 2, 3]) {
    const q = [...p]; q[i] = flip(q[i]);
    assert.throws(() => decrypt(q.join('.')), /decrypt nahi hua|format/);
  }
  assert.throws(() => decrypt(['v2', ...p.slice(1)].join('.')), /format/);
  assert.throws(() => decrypt('garbage'), /format/);
  assert.throws(() => decrypt(''), /format/);
});

test('wrong key cannot decrypt; missing/short key gives clear error', () => {
  const enc = encrypt('secret-token');
  withKey(Buffer.alloc(32, 9).toString('base64'), () => assert.throws(() => decrypt(enc), /decrypt nahi hua/));
  withKey(undefined, () => { assert.throws(() => encrypt('x'), /TOKEN_ENC_KEY set nahi hai/); assert.throws(() => decrypt(enc), /TOKEN_ENC_KEY set nahi hai/); });
  withKey(Buffer.alloc(16, 1).toString('base64'), () => assert.throws(() => encrypt('x'), /32 bytes/));
  assert.equal(decrypt(enc), 'secret-token'); // key wapas theek
});

test('state: sign/verify, tamper, expiry, future ts, wrong key', () => {
  const now = Date.now();
  const s = signState({ kind: 'youtube', brand_id: null, ts: now });
  assert.deepEqual(verifyState(s, { now }), { kind: 'youtube', brand_id: null, ts: now });

  const [body, sig] = s.split('.');
  const forged = Buffer.from(JSON.stringify({ kind: 'drive', brand_id: null, ts: now })).toString('base64url');
  assert.throws(() => verifyState(`${forged}.${sig}`, { now }), e => e.code === 'bad_state');
  assert.throws(() => verifyState(`${body}.${sig.slice(0, -2)}xx`, { now }), e => e.code === 'bad_state');
  assert.throws(() => verifyState(body, { now }), e => e.code === 'bad_state');
  assert.throws(() => verifyState('', { now }), e => e.code === 'bad_state');
  assert.throws(() => verifyState('a.b', { now }), e => e.code === 'bad_state');

  assert.doesNotThrow(() => verifyState(s, { now: now + 9 * 60 * 1000 }));
  assert.throws(() => verifyState(s, { now: now + 11 * 60 * 1000 }), e => e.code === 'state_expired');
  const future = signState({ kind: 'drive', ts: now + 3600 * 1000 });
  assert.throws(() => verifyState(future, { now }), e => e.code === 'state_expired');

  withKey(Buffer.alloc(32, 5).toString('base64'), () => assert.throws(() => verifyState(s, { now }), e => e.code === 'bad_state'));
});

test('safeEqual', () => {
  assert.equal(safeEqual('pw', 'pw'), true);
  assert.equal(safeEqual('pw', 'pw2'), false);
  assert.equal(safeEqual('', 'pw'), false);
  assert.equal(safeEqual(undefined, 'pw'), false);
  assert.equal(KEY_B64.length > 0, true);
});
