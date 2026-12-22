import { FakeDB, FakeGoogle, install } from './helpers.mjs';
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  GoogleError, escapeDriveName, resolveDrivePath, buildVideoResource, buildTags, limitBytes, limitChars,
  refreshAccessToken, getMyChannel, uploadVideo, driveReadRange,
} from '../../api/_lib/google.js';

let g, restore;
beforeEach(() => { g = new FakeGoogle(); restore = install(new FakeDB(), g); process.env.YT_UPLOAD_CHUNK = '262144'; });
afterEach(() => restore());
const noSleep = async () => {};

test('escapeDriveName escapes backslash and single quote', () => {
  assert.equal(escapeDriveName("O'Brien"), "O\\'Brien");
  assert.equal(escapeDriveName('a\\b'), 'a\\\\b');
  assert.equal(escapeDriveName("x\\'y"), "x\\\\\\'y");
});

test('resolveDrivePath: walks folders, escapes quotes in queries, injection cannot break out', async () => {
  const evil = "x' or name contains '";
  g.addFile(`Asort's Shorts/Dr \\ Khare/${evil}.mp4`, Buffer.from('hello'));
  const f = await resolveDrivePath('AT', `Asort's Shorts/Dr \\ Khare/${evil}.mp4`);
  assert.equal(f.size, 5); assert.equal(f.name, `${evil}.mp4`);
  assert.equal(g.queries.length, 3);
  assert.ok(g.queries[0].startsWith("name = 'Asort\\'s Shorts' and 'root' in parents"));
  assert.ok(g.queries[1].startsWith("name = 'Dr \\\\ Khare'"));
  assert.ok(g.queries[2].startsWith("name = 'x\\' or name contains \\'.mp4'"), g.queries[2]);
  assert.ok(g.queries.every(q => q.endsWith('trashed = false')));
});

test('resolveDrivePath: errors for missing folder/file, bad paths (no query for ..), empty file', async () => {
  g.addFile('A/B/c.mp4', Buffer.from('x'));
  await assert.rejects(resolveDrivePath('AT', 'A/NOPE/c.mp4'), e => e.code === 'not_found' && /A\/NOPE/.test(e.message) && e.permanent);
  await assert.rejects(resolveDrivePath('AT', 'A/B/zzz.mp4'), e => e.code === 'not_found' && /file nahi mili/.test(e.message));
  const n = g.queries.length;
  for (const bad of ['', '/', '../etc/passwd', 'A/../B/c.mp4', './x.mp4']) {
    await assert.rejects(resolveDrivePath('AT', bad), e => e.code === 'bad_path', bad);
  }
  assert.equal(g.queries.length, n, 'bad path par Drive ko query nahi jaani chahiye');
  g.addFile('A/empty.mp4', Buffer.alloc(0));
  await assert.rejects(resolveDrivePath('AT', 'A/empty.mp4'), e => e.code === 'bad_request');
  assert.equal((await resolveDrivePath('AT', '/A//B/c.mp4/')).size, 1, 'extra slashes theek');
});

test('driveReadRange returns exact range and handles servers that ignore Range', async () => {
  const data = crypto.randomBytes(1000); g.addFile('f.mp4', data);
  const id = g.nodes[0].id;
  assert.ok((await driveReadRange('AT', id, 100, 199)).equals(data.subarray(100, 200)));
  await assert.rejects(driveReadRange('AT', 'missing', 0, 9, { sleep: noSleep }), e => e.code === 'not_found');
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(data, { status: 200 }); // Range ignore
  assert.ok((await driveReadRange('AT', id, 100, 199)).equals(data.subarray(100, 200)));
  globalThis.fetch = real;
});

test('buildVideoResource: limits and sanitising', () => {
  const r = buildVideoResource({ title: `  <b>${'अ'.repeat(120)}</b>\n`, description: 'x'.repeat(10) + ' <script>', tags: ['a'], privacy: 'unlisted' });
  assert.equal(Array.from(r.snippet.title).length, 100); assert.ok(!/[<>]/.test(r.snippet.title) && !/[<>]/.test(r.snippet.description));
  assert.equal(r.status.privacyStatus, 'unlisted'); assert.equal(r.status.selfDeclaredMadeForKids, false); assert.equal('publishAt' in r.status, false);
  assert.equal(r.snippet.categoryId, '22');

  const hindi = buildVideoResource({ title: 't', description: 'नमस्ते '.repeat(900) });
  assert.ok(Buffer.byteLength(hindi.snippet.description) <= 5000);
  assert.ok(Buffer.byteLength(hindi.snippet.description) > 4900, 'zyada kaata nahi jaana chahiye');

  const at = '2030-01-02T03:04:05.000Z';
  const s = buildVideoResource({ title: 't', description: '', privacy: 'public', publishAt: at });
  assert.equal(s.status.privacyStatus, 'private'); assert.equal(s.status.publishAt, at);
  assert.throws(() => buildVideoResource({ title: ' <> ', description: '' }), e => e.code === 'bad_request');
  process.env.YT_CATEGORY_ID = '26';
  assert.equal(buildVideoResource({ title: 't' }).snippet.categoryId, '26'); delete process.env.YT_CATEGORY_ID;
});

test('buildTags: dedupe, strip #, total <= 500 chars (quotes counted for tags with spaces)', () => {
  assert.deepEqual(buildTags(['#Shorts', 'shorts', ' real  estate ', '', 5, '<x>']), ['Shorts', 'real estate', 'x']);
  const many = Array.from({ length: 200 }, (_, i) => `tag number ${i}`);
  const out = buildTags(many);
  const total = out.reduce((a, t, i) => a + t.length + (t.includes(' ') ? 2 : 0) + (i ? 1 : 0), 0);
  assert.ok(total <= 500 && out.length > 10, `${total} ${out.length}`);
  assert.deepEqual(buildTags('nope'), []);
  assert.equal(limitBytes('abc', 2), 'ab'); assert.equal(limitChars('😀😀😀', 2), '😀😀');
});

test('refreshAccessToken: invalid_grant is permanent; 503 retried; no secrets in errors', async () => {
  g.refresh.good = 'AT-good'; g.refresh.dead = 'invalid_grant';
  assert.equal(await refreshAccessToken('good'), 'AT-good');
  await assert.rejects(refreshAccessToken('dead'), e => e instanceof GoogleError && e.code === 'invalid_grant' && e.permanent && !/dead/.test(e.message));
  let n = 0; const real = globalThis.fetch;
  globalThis.fetch = async (u, o) => (++n < 3 ? new Response('{}', { status: 503 }) : real(u, o));
  assert.equal(await refreshAccessToken('good', { sleep: noSleep }), 'AT-good'); assert.equal(n, 3);
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  await assert.rejects(refreshAccessToken('good', { sleep: noSleep }), e => e.code === 'retryable' && !e.permanent);
  globalThis.fetch = real;
  delete process.env.GOOGLE_CLIENT_SECRET;
  await assert.rejects(refreshAccessToken('good'), e => e.code === 'config');
  process.env.GOOGLE_CLIENT_SECRET = 'csecret';
});

test('getMyChannel: found / none', async () => {
  g.channelOf.AT = { id: 'UC1', title: 'T' };
  assert.deepEqual(await getMyChannel('AT'), { id: 'UC1', title: 'T' });
  await assert.rejects(getMyChannel('other'), e => e.code === 'no_channel');
});

test('uploadVideo: deadline in the past aborts before sending data (retryable, code deadline)', async () => {
  const data = crypto.randomBytes(300000); g.addFile('v.mp4', data);
  await assert.rejects(
    uploadVideo({ accessToken: 'AT', driveToken: 'AT', fileId: g.nodes[0].id, size: data.length, resource: buildVideoResource({ title: 't' }), deadline: Date.now() - 1 }),
    e => e.code === 'deadline' && !e.permanent);
  assert.equal(Object.values(g.sessions).every(s => s.got.length === 0), true);
});

test('uploadVideo: gives up after maxStrikes consecutive 503s (retryable); 308 without Range restarts from 0', async () => {
  const data = crypto.randomBytes(300000); g.addFile('v.mp4', data); const fileId = g.nodes[0].id;
  g.plan = Array(20).fill('503');
  await assert.rejects(uploadVideo({ accessToken: 'AT', driveToken: 'AT', fileId, size: data.length, resource: buildVideoResource({ title: 't' }), sleep: noSleep, maxStrikes: 2 }),
    e => e.code === 'retryable' && /backend error/.test(e.message));
  g.plan = ['503', 'ok', 'ok']; // 503 phir status query (kuch nahi mila, Range nahi) -> offset 0 se dobara
  const id = await uploadVideo({ accessToken: 'AT', driveToken: 'AT', fileId, size: data.length, resource: buildVideoResource({ title: 't' }), sleep: noSleep });
  assert.match(id, /^vid/);
  assert.ok(Object.values(g.sessions).at(-1).got.equals(data));
});

test('uploadVideo: init failure is classified (403 quota / 401)', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (u, o) => (String(u).includes('/upload/youtube/') ? new Response(JSON.stringify({ error: { message: 'q', errors: [{ reason: 'quotaExceeded' }] } }), { status: 403 }) : real(u, o));
  await assert.rejects(uploadVideo({ accessToken: 'AT', driveToken: 'AT', fileId: 'x', size: 10, resource: {} }), e => e.code === 'quota' && !e.permanent);
  globalThis.fetch = async () => new Response('{}', { status: 401 });
  await assert.rejects(uploadVideo({ accessToken: 'AT', driveToken: 'AT', fileId: 'x', size: 10, resource: {} }), e => e.code === 'auth' && e.permanent);
  globalThis.fetch = real;
});
