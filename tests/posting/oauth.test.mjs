import { FakeDB, FakeGoogle, install, call, uuid } from './helpers.mjs';
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import start from '../../api/oauth-start.js';
import callback from '../../api/oauth-callback.js';
import channelsApi from '../../api/channels.js';
import { decrypt, signState } from '../../api/_lib/crypto.js';

let db, g, restore, logs, origErr;
beforeEach(() => {
  db = new FakeDB(); g = new FakeGoogle(); restore = install(db, g);
  logs = []; origErr = console.error; console.error = (...a) => logs.push(a.join(' '));
});
afterEach(() => { restore(); console.error = origErr; });

const get = (h, query) => call(h, { method: 'GET', query });
const loc = r => r.headers.location;

test('oauth-start: password check, kind check, redirect params', async () => {
  assert.equal((await get(start, { kind: 'youtube', p: 'wrong' })).statusCode, 401);
  assert.equal((await get(start, { kind: 'youtube' })).statusCode, 401);
  assert.equal((await get(start, { kind: 'gmail', p: 'pw' })).statusCode, 400);
  assert.equal((await get(start, { kind: 'youtube', p: 'pw', brand_id: 'nope' })).statusCode, 400);
  assert.equal((await call(start, { method: 'POST' })).statusCode, 405);

  const brand = uuid();
  const r = await get(start, { kind: 'youtube', p: 'pw', brand_id: brand });
  assert.equal(r.statusCode, 302);
  const u = new URL(loc(r));
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(u.searchParams.get('client_id'), 'cid');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://app.test/api/oauth-callback');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('prompt'), 'consent');
  assert.equal(u.searchParams.get('include_granted_scopes'), 'false');
  assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly');
  assert.ok(u.searchParams.get('state'));
  assert.ok(!loc(r).includes('pw') || !u.searchParams.has('p'), 'password redirect URL mein nahi jaana chahiye');
  assert.equal(u.searchParams.has('p'), false);

  const d = await get(start, { kind: 'drive', p: 'pw' });
  assert.equal(new URL(loc(d)).searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.readonly');
});

async function stateFor(kind, brand_id = null) {
  const r = await get(start, { kind, p: 'pw', ...(brand_id ? { brand_id } : {}) });
  return new URL(loc(r)).searchParams.get('state');
}
const YT_SCOPE = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';

test('callback youtube: upserts channel with encrypted token, redirect has no token, no token in logs', async () => {
  const brand = uuid(); db.t.brands.push({ id: brand, name: 'Asort', rules: '' });
  g.codes.c1 = { access_token: 'AT-secret-1', refresh_token: 'RT-secret-1', scope: YT_SCOPE };
  g.channelOf['AT-secret-1'] = { id: 'UC123', title: 'Asort Hindi' };
  const r = await get(callback, { code: 'c1', state: await stateFor('youtube', brand) });
  assert.equal(r.statusCode, 302);
  assert.equal(loc(r), '/portal.html?connected=youtube');
  for (const secret of ['AT-secret-1', 'RT-secret-1', 'c1']) assert.ok(!loc(r).includes(secret));
  assert.equal(db.t.channels.length, 1);
  const ch = db.t.channels[0];
  assert.equal(ch.yt_channel_id, 'UC123'); assert.equal(ch.title, 'Asort Hindi'); assert.equal(ch.brand_id, brand); assert.equal(ch.status, 'connected');
  assert.ok(!ch.refresh_token_enc.includes('RT-secret-1'));
  assert.equal(decrypt(ch.refresh_token_enc), 'RT-secret-1');
  assert.equal(g.tokenCalls[0].redirect_uri, 'https://app.test/api/oauth-callback');
  assert.ok(!JSON.stringify(logs).includes('secret'));
});

test('callback youtube: reconnect updates token + status but keeps brand when no brand_id given', async () => {
  const brand = uuid();
  db.t.channels.push({ id: uuid(), yt_channel_id: 'UC123', title: 'Old', brand_id: brand, status: 'needs_reauth', refresh_token_enc: 'old' });
  g.codes.c2 = { access_token: 'AT2', refresh_token: 'RT2', scope: YT_SCOPE };
  g.channelOf.AT2 = { id: 'UC123', title: 'New Title' };
  const r = await get(callback, { code: 'c2', state: await stateFor('youtube') });
  assert.equal(loc(r), '/portal.html?connected=youtube');
  assert.equal(db.t.channels.length, 1);
  const ch = db.t.channels[0];
  assert.equal(ch.status, 'connected'); assert.equal(ch.title, 'New Title'); assert.equal(ch.brand_id, brand);
  assert.equal(decrypt(ch.refresh_token_enc), 'RT2');
});

test('callback drive: saves single drive_connection row with email', async () => {
  g.codes.d1 = { access_token: 'ATD', refresh_token: 'RTD', scope: 'https://www.googleapis.com/auth/drive.readonly' };
  g.emailOf.ATD = 'me@example.com';
  let r = await get(callback, { code: 'd1', state: await stateFor('drive') });
  assert.equal(loc(r), '/portal.html?connected=drive');
  assert.equal(db.t.drive_connection.length, 1);
  assert.equal(db.t.drive_connection[0].id, 1); assert.equal(db.t.drive_connection[0].email, 'me@example.com');
  assert.equal(decrypt(db.t.drive_connection[0].refresh_token_enc), 'RTD');
  // dobara connect: row update hoti hai, duplicate nahi; email na mile to null
  g.codes.d2 = { access_token: 'ATD2', refresh_token: 'RTD2', scope: 'https://www.googleapis.com/auth/drive.readonly' };
  r = await get(callback, { code: 'd2', state: await stateFor('drive') });
  assert.equal(db.t.drive_connection.length, 1);
  assert.equal(db.t.drive_connection[0].email, null);
  assert.equal(decrypt(db.t.drive_connection[0].refresh_token_enc), 'RTD2');
});

test('callback errors: safe short codes only', async () => {
  const errOf = async q => loc(await get(callback, q));
  assert.equal(await errOf({ error: 'access_denied', state: 'x' }), '/portal.html?error=consent_denied');
  assert.equal(await errOf({ error: 'server_error' }), '/portal.html?error=google_error');
  assert.equal(await errOf({ code: 'c', state: 'garbage' }), '/portal.html?error=bad_state');
  assert.equal(await errOf({ code: 'c' }), '/portal.html?error=bad_state');
  assert.equal(await errOf({ code: 'c', state: signState({ kind: 'youtube', ts: Date.now() - 11 * 60000 }) }), '/portal.html?error=state_expired');
  assert.equal(await errOf({ code: 'c', state: signState({ kind: 'admin', ts: Date.now() }) }), '/portal.html?error=bad_state');
  assert.equal(await errOf({ state: await stateFor('youtube') }), '/portal.html?error=no_code');
  assert.equal(await errOf({ code: 'unknown', state: await stateFor('youtube') }), '/portal.html?error=token_exchange');

  g.codes.nr = { access_token: 'A', scope: YT_SCOPE }; // refresh_token nahi
  assert.equal(await errOf({ code: 'nr', state: await stateFor('youtube') }), '/portal.html?error=no_refresh_token');
  g.codes.ms = { access_token: 'A', refresh_token: 'R', scope: 'https://www.googleapis.com/auth/youtube.upload' }; // readonly untick
  assert.equal(await errOf({ code: 'ms', state: await stateFor('youtube') }), '/portal.html?error=missing_scope');
  g.codes.nc = { access_token: 'ANC', refresh_token: 'R', scope: YT_SCOPE };
  assert.equal(await errOf({ code: 'nc', state: await stateFor('youtube') }), '/portal.html?error=no_channel');
  assert.equal(db.t.channels.length, 0);
  assert.ok(!JSON.stringify(logs).includes('unknown'));
  assert.equal((await call(callback, { method: 'POST' })).statusCode, 405);
});

test('callback: DB failure -> save_failed and log has code only', async () => {
  g.codes.c9 = { access_token: 'AT9', refresh_token: 'RT9', scope: YT_SCOPE };
  g.channelOf.AT9 = { id: 'UC9', title: 'X' };
  const state = await stateFor('youtube');
  const real = globalThis.fetch;
  globalThis.fetch = async (u, o) => String(u).startsWith('https://sb.test/') ? new Response('{"message":"boom RT9"}', { status: 500 }) : real(u, o);
  const r = await get(callback, { code: 'c9', state });
  assert.equal(loc(r), '/portal.html?error=save_failed');
  assert.ok(!JSON.stringify(logs).includes('RT9'));
});

test('channels.list never leaks refresh_token_enc, joins brand, includes drive status', async () => {
  const brand = uuid(); db.t.brands.push({ id: brand, name: 'Asort', rules: 'r' });
  db.t.channels.push({ id: uuid(), yt_channel_id: 'UC1', title: 'A', brand_id: brand, status: 'connected', refresh_token_enc: 'v1.SECRET.x.y', created_at: '2026-01-01', updated_at: '2026-01-01' });
  db.t.channels.push({ id: uuid(), yt_channel_id: 'UC2', title: 'B', brand_id: null, status: 'needs_reauth', refresh_token_enc: 'v1.SECRET2.x.y', created_at: '2026-01-02', updated_at: '2026-01-02' });
  let r = await call(channelsApi, { body: { action: 'list' } });
  assert.equal(r.statusCode, 200);
  assert.ok(!JSON.stringify(r.body).includes('SECRET'));
  assert.ok(!JSON.stringify(r.body).includes('refresh_token'));
  assert.equal(r.body.channels.length, 2);
  assert.equal(r.body.channels[0].brand_name, 'Asort'); assert.equal(r.body.channels[1].brand_name, null);
  assert.deepEqual(r.body.drive, { connected: false });
  db.t.drive_connection.push({ id: 1, email: 'me@x.com', refresh_token_enc: 'v1.DRIVESECRET', updated_at: 't' });
  r = await call(channelsApi, { body: { action: 'list' } });
  assert.equal(r.body.drive.connected, true); assert.equal(r.body.drive.email, 'me@x.com');
  assert.ok(!JSON.stringify(r.body).includes('DRIVESECRET'));
});

test('channels: auth, update, remove (cascade), validation', async () => {
  assert.equal((await call(channelsApi, { body: { action: 'list' }, password: 'bad' })).statusCode, 401);
  const brand = uuid(), cid = uuid();
  db.t.channels.push({ id: cid, yt_channel_id: 'UC1', title: 'A', brand_id: null, status: 'connected', refresh_token_enc: 'x' });
  db.t.post_queue.push({ id: uuid(), channel_id: cid, status: 'queued' });
  assert.equal((await call(channelsApi, { body: { action: 'update', id: 'bad', brand_id: brand } })).statusCode, 400);
  assert.equal((await call(channelsApi, { body: { action: 'update', id: cid, brand_id: 'bad' } })).statusCode, 400);
  assert.equal((await call(channelsApi, { body: { action: 'update', id: cid } })).statusCode, 400);
  assert.equal((await call(channelsApi, { body: { action: 'update', id: uuid(), brand_id: brand } })).statusCode, 404);
  assert.equal((await call(channelsApi, { body: { action: 'update', id: cid, brand_id: brand } })).statusCode, 200);
  assert.equal(db.t.channels[0].brand_id, brand);
  assert.equal((await call(channelsApi, { body: { action: 'update', id: cid, brand_id: null } })).statusCode, 200);
  assert.equal(db.t.channels[0].brand_id, null);
  assert.equal((await call(channelsApi, { body: { action: 'remove', id: 'x' } })).statusCode, 400);
  assert.equal((await call(channelsApi, { body: { action: 'remove', id: cid } })).statusCode, 200);
  assert.equal(db.t.channels.length, 0); assert.equal(db.t.post_queue.length, 0);
  assert.equal((await call(channelsApi, { body: { action: 'nope' } })).statusCode, 400);
});
