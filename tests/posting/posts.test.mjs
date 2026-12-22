import { FakeDB, FakeGoogle, install, call, uuid } from './helpers.mjs';
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import posts from '../../api/posts.js';
import { encrypt } from '../../api/_lib/crypto.js';

let db, g, restore, jobId, chA, chB, src;
const FUTURE = () => new Date(Date.now() + 86400000).toISOString();

function seed() {
  jobId = uuid(); chA = uuid(); chB = uuid();
  db.t.clip_jobs.push({
    id: jobId, status: 'done',
    output: {
      folder: `ShortsTool/${jobId}`,
      shorts: [1, 2, 3].map(i => ({
        index: i, clip_name: `short_0${i}`, file: `ShortsTool/${jobId}/short_0${i}.mp4`,
        title: `Title ${i}`, description: `Desc ${i}`, hashtags: ['#Shorts', '#Asort'], tags: ['asort', 'real estate'],
      })),
    },
  });
  db.t.channels.push(
    { id: chA, yt_channel_id: 'UCA', title: 'Channel A', status: 'connected', refresh_token_enc: encrypt('RT-A') },
    { id: chB, yt_channel_id: 'UCB', title: 'Channel B', status: 'connected', refresh_token_enc: encrypt('RT-B') },
  );
  db.t.drive_connection.push({ id: 1, email: 'd@x.com', refresh_token_enc: encrypt('RT-D') });
  g.refresh['RT-A'] = 'AT-A'; g.refresh['RT-B'] = 'AT-B'; g.refresh['RT-D'] = 'AT-D';
  src = crypto.randomBytes(1300000);
  for (const i of [1, 2, 3]) g.addFile(`ShortsTool/${jobId}/short_0${i}.mp4`, src);
}
const enq = items => call(posts, { body: { action: 'enqueue', job_id: jobId, items } });
const rows = () => db.t.post_queue;

beforeEach(() => {
  db = new FakeDB(); g = new FakeGoogle(); restore = install(db, g); seed();
  process.env.YT_UPLOAD_CHUNK = '524288'; delete process.env.RUN_BUDGET_MS;
});
afterEach(() => { restore(); delete process.env.RUN_BUDGET_MS; });

test('enqueue: auth + basic validation', async () => {
  assert.equal((await call(posts, { body: { action: 'list' }, password: 'x' })).statusCode, 401);
  assert.equal((await call(posts, { body: { action: 'zzz' } })).statusCode, 400);
  const bad = async (items, re, job = jobId) => {
    const r = await call(posts, { body: { action: 'enqueue', job_id: job, items } });
    assert.equal(r.statusCode, 400, JSON.stringify(r.body)); assert.match(r.body.error, re);
  };
  await bad([], /items/);
  await bad([{ clip_name: 'short_01', channel_id: chA }], /job_id/, 'nope');
  await bad([{ clip_name: 'short_09', channel_id: chA }], /short_09/);
  await bad([{ clip_name: 'short_01', channel_id: 'x' }], /channel_id/);
  await bad([{ clip_name: 'short_01', channel_id: uuid() }], /channel nahi mila/);
  await bad([{ clip_name: 'short_01', channel_id: chA, privacy: 'secret' }], /privacy/);
  await bad([{ clip_name: 'short_01', channel_id: chA, publish_at: 'kal' }], /ISO/);
  await bad([{ clip_name: 'short_01', channel_id: chA, publish_at: new Date(Date.now() - 1000).toISOString() }], /future/);
  await bad([{ clip_name: 'short_01', channel_id: chA, publish_at: FUTURE(), privacy: 'public' }], /private/);
  await bad([{ clip_name: 'short_01', channel_id: chA, title: '   ' }], /title khali/);
  await bad([{ clip_name: 'short_01', channel_id: chA, title: 'x'.repeat(101) }], /100/);
  await bad([{ clip_name: 'short_01', channel_id: chA }, { clip_name: 'short_01', channel_id: chA }], /do baar/);
  db.t.channels[1].status = 'needs_reauth';
  await bad([{ clip_name: 'short_01', channel_id: chB }], /needs_reauth/);
  db.t.clip_jobs[0].status = 'processing';
  await bad([{ clip_name: 'short_01', channel_id: chA }], /processing/);
  assert.equal(rows().length, 0);
  assert.equal((await call(posts, { body: { action: 'enqueue', job_id: uuid(), items: [{}] } })).statusCode, 404);
});

test('enqueue: defaults from job output (+hashtags), overrides, dedupe', async () => {
  const at = FUTURE();
  const r = await enq([
    { clip_name: 'short_01', channel_id: chA },
    { clip_name: 'short_01', channel_id: chB, publish_at: at },
    { clip_name: 'short_02', channel_id: chA, title: 'Custom', description: 'Mera desc', tags: ['a'], privacy: 'unlisted' },
  ]);
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.posts.length, 3);
  const [p1, p2, p3] = rows();
  assert.equal(p1.title, 'Title 1'); assert.equal(p1.description, 'Desc 1\n\n#Shorts #Asort');
  assert.deepEqual(p1.tags, ['asort', 'real estate']); assert.equal(p1.privacy, 'private'); assert.equal(p1.publish_at, null);
  assert.equal(p1.drive_path, `ShortsTool/${jobId}/short_01.mp4`); assert.equal(p1.status, 'queued');
  assert.equal(p2.publish_at, at); assert.equal(p2.privacy, 'private');
  assert.equal(p3.title, 'Custom'); assert.equal(p3.description, 'Mera desc'); assert.deepEqual(p3.tags, ['a']); assert.equal(p3.privacy, 'unlisted');

  const dup = await enq([{ clip_name: 'short_01', channel_id: chA }, { clip_name: 'short_03', channel_id: chA }]);
  assert.equal(dup.statusCode, 409); assert.match(dup.body.error, /short_01 -> Channel A/); assert.equal(rows().length, 3, 'kuch bhi insert nahi hona chahiye');
});

test('enqueue: concurrent duplicate (unique constraint 23505) -> friendly 409', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (u, o = {}) => (String(u).includes('post_queue?job_id=eq.') ? new Response('[]', { status: 200 }) : real(u, o)); // pre-check ko andha karo
  db.t.post_queue.push({ id: uuid(), job_id: jobId, clip_name: 'short_01', channel_id: chA, status: 'queued', seq: 0 });
  const r = await enq([{ clip_name: 'short_01', channel_id: chA }]);
  assert.equal(r.statusCode, 409); assert.match(r.body.error, /pehle se queue/);
});

test('list / retry / cancel', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }, { clip_name: 'short_02', channel_id: chA }]);
  let l = await call(posts, { body: { action: 'list', job_id: jobId } });
  assert.equal(l.body.posts.length, 2); assert.equal(l.body.posts[0].channel_title, 'Channel A');
  assert.equal((await call(posts, { body: { action: 'list', status: 'bogus' } })).statusCode, 400);
  assert.equal((await call(posts, { body: { action: 'list', status: 'queued' } })).body.posts.length, 2);
  const [a, b] = rows();
  assert.equal((await call(posts, { body: { action: 'retry', id: a.id } })).statusCode, 409); // queued retry nahi
  assert.equal((await call(posts, { body: { action: 'cancel', id: a.id } })).statusCode, 200);
  assert.equal(a.status, 'cancelled');
  assert.equal((await call(posts, { body: { action: 'cancel', id: a.id } })).statusCode, 409);
  b.status = 'failed'; b.attempts = 3; b.error = 'x';
  assert.equal((await call(posts, { body: { action: 'cancel', id: b.id } })).statusCode, 409);
  const rt = await call(posts, { body: { action: 'retry', id: b.id } });
  assert.equal(rt.statusCode, 200); assert.equal(b.status, 'queued'); assert.equal(b.attempts, 0); assert.equal(b.error, null);
  assert.equal((await call(posts, { body: { action: 'retry', id: a.id } })).statusCode, 200); // cancelled -> queued
  assert.equal((await call(posts, { body: { action: 'retry', id: 'bad' } })).statusCode, 400);
});

test('run: resumable upload with 503 + partial chunk resume, bytes arrive intact, scheduled via publishAt', async () => {
  const at = FUTURE();
  await enq([{ clip_name: 'short_01', channel_id: chA, publish_at: at }]);
  g.plan = ['ok', '503', 'partial', 'ok'];
  const r = await call(posts, { body: { action: 'run' } });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.uploaded.length, 1); assert.equal(r.body.uploaded[0].yt_video_id, 'vid1');
  assert.equal(r.body.stopped, 'queue_empty'); assert.equal(r.body.queued_left, 0);
  const s = g.sessions.s1;
  assert.ok(s.got.equals(src), 'YouTube ko bheje bytes original se match hone chahiye');
  assert.equal(s.token, 'AT-A', 'channel ka token use hona chahiye, drive ka nahi');
  assert.deepEqual(g.inits[0].status, { privacyStatus: 'private', selfDeclaredMadeForKids: false, publishAt: at });
  assert.equal(g.inits[0].snippet.title, 'Title 1'); assert.equal(g.inits[0].snippet.categoryId, '22');
  assert.equal(g.inits[0].snippet.description, 'Desc 1\n\n#Shorts #Asort');
  const p = rows()[0];
  assert.equal(p.status, 'uploaded'); assert.equal(p.yt_video_id, 'vid1'); assert.equal(p.error, null); assert.equal(p.attempts, 1);
  assert.equal(g.plan.length, 0, 'poora plan consume hona chahiye');
});

test('run: Drive aur YouTube tokens alag-alag scope ke hain: Drive padhne par Drive token, upload par YouTube token (regression)', async () => {
  g.driveOnly.add('AT-D'); // drive token ke paas YouTube scope nahi
  g.ytOnly.add('AT-A');    // channel token ke paas Drive scope nahi
  await enq([{ clip_name: 'short_01', channel_id: chA }]);
  const r = await call(posts, { body: { action: 'run' } });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.uploaded.length, 1, JSON.stringify(r.body));
  assert.ok(g.sessions.s1.got.equals(src));
  assert.equal(g.sessions.s1.token, 'AT-A');
  assert.equal(rows()[0].status, 'uploaded');
});

test('run: response lost after full upload -> status query returns 200 with id (no double upload)', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }]);
  process.env.YT_UPLOAD_CHUNK = '2097152'; // poori file ek chunk
  g.plan = ['partial']; // 262144 bytes store karke 503; baaki file nahi gayi
  g.plan.push('ok');
  const r = await call(posts, { body: { action: 'run' } });
  assert.equal(r.body.uploaded.length, 1);
  assert.ok(g.sessions.s1.got.equals(src));
  assert.equal(Object.keys(g.sessions).length, 1, 'ek hi upload session');
});

test('run: tokens refreshed once per run per account; two channels, two posts', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }, { clip_name: 'short_02', channel_id: chA }, { clip_name: 'short_03', channel_id: chB }]);
  const r = await call(posts, { body: { action: 'run', max: 5 } });
  assert.equal(r.body.uploaded.length, 3);
  const used = g.tokenCalls.filter(t => t.grant_type === 'refresh_token').map(t => t.refresh_token).sort();
  assert.deepEqual(used, ['RT-A', 'RT-B', 'RT-D']);
  assert.deepEqual(Object.values(g.sessions).map(s => s.token).sort(), ['AT-A', 'AT-A', 'AT-B']);
});

test('run: max is respected', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }, { clip_name: 'short_02', channel_id: chA }, { clip_name: 'short_03', channel_id: chA }]);
  const r = await call(posts, { body: { action: 'run', max: 1 } });
  assert.equal(r.body.uploaded.length, 1); assert.equal(r.body.stopped, 'max'); assert.equal(r.body.queued_left, 2);
});

test('run: invalid_grant on channel -> channel needs_reauth, post failed, other channel continues', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }, { clip_name: 'short_02', channel_id: chB }]);
  g.refresh['RT-A'] = 'invalid_grant';
  const r = await call(posts, { body: { action: 'run' } });
  assert.equal(r.body.failed.length, 1); assert.match(r.body.failed[0].error, /dobara connect/);
  assert.equal(r.body.uploaded.length, 1);
  assert.equal(db.t.channels.find(c => c.id === chA).status, 'needs_reauth');
  assert.equal(db.t.channels.find(c => c.id === chB).status, 'connected');
  const [a, b] = rows();
  assert.equal(a.status, 'failed'); assert.equal(b.status, 'uploaded');
});

test('run: needs_reauth channel is failed without calling Google', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }]);
  db.t.channels[0].status = 'needs_reauth';
  const r = await call(posts, { body: { action: 'run' } });
  assert.equal(r.body.failed.length, 1); assert.equal(g.tokenCalls.length, 0);
});

test('run: Drive token invalid_grant -> post requeued with attempt restored, run stops', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }, { clip_name: 'short_02', channel_id: chA }]);
  g.refresh['RT-D'] = 'invalid_grant';
  const r = await call(posts, { body: { action: 'run', max: 5 } });
  assert.equal(r.body.stopped, 'drive_reauth'); assert.match(r.body.error, /Drive/);
  assert.deepEqual(rows().map(p => [p.status, p.attempts]), [['queued', 0], ['queued', 0]]);
  assert.equal(db.t.channels[0].status, 'connected', 'channel ko galti se needs_reauth nahi karna');
});

test('run: Drive not connected -> 400; missing file -> failed with message', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }]);
  g.nodes = g.nodes.filter(n => n.name !== 'short_01.mp4');
  let r = await call(posts, { body: { action: 'run' } });
  assert.equal(r.body.failed.length, 1); assert.match(r.body.failed[0].error, /file nahi mili/);
  db.t.drive_connection.length = 0;
  r = await call(posts, { body: { action: 'run' } });
  assert.equal(r.statusCode, 400); assert.match(r.body.error, /Drive connect nahi hai/);
});

test('run: permanent YouTube error (400) -> failed at once; no retry', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }]);
  g.plan = ['400'];
  const r = await call(posts, { body: { action: 'run' } });
  assert.equal(r.body.failed.length, 1); assert.match(r.body.failed[0].error, /invalid metadata/);
  assert.equal(rows()[0].status, 'failed'); assert.equal(rows()[0].attempts, 1);
});

test('run: retryable failure stays queued, no hot loop within a run, becomes failed on 3rd attempt', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }]);
  const always503 = () => { g.plan = Array(40).fill('503'); };
  always503();
  let r = await call(posts, { body: { action: 'run', max: 5 } });
  assert.equal(r.body.requeued.length, 1); assert.equal(r.body.stopped, 'retry_later');
  assert.equal(rows()[0].status, 'queued'); assert.equal(rows()[0].attempts, 1); assert.match(rows()[0].error, /backend error/);
  always503(); g.sessions = {};
  r = await call(posts, { body: { action: 'run', max: 5 } });
  assert.equal(rows()[0].status, 'queued'); assert.equal(rows()[0].attempts, 2);
  always503();
  r = await call(posts, { body: { action: 'run', max: 5 } });
  assert.equal(r.body.failed.length, 1); assert.equal(rows()[0].status, 'failed'); assert.equal(rows()[0].attempts, 3);
});

test('run: YouTube quota exceeded -> attempt not burned, run stops, rest stays queued', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }, { clip_name: 'short_02', channel_id: chA }]);
  g.plan = ['quota'];
  const r = await call(posts, { body: { action: 'run', max: 5 } });
  assert.equal(r.body.stopped, 'quota_exceeded'); assert.match(r.body.error, /quota/);
  assert.deepEqual(rows().map(p => [p.status, p.attempts]), [['queued', 0], ['queued', 0]]);
});

test('run: time budget stops starting new uploads', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }, { clip_name: 'short_02', channel_id: chA }]);
  process.env.RUN_BUDGET_MS = '60'; g.delayMs = 15;
  const r = await call(posts, { body: { action: 'run', max: 5 } });
  assert.equal(r.body.uploaded.length, 1); assert.equal(r.body.stopped, 'time_budget'); assert.equal(r.body.queued_left, 1);
  assert.deepEqual(rows().map(p => p.status), ['uploaded', 'queued']);
});

test('run: budget already exhausted before first claim leaves the queue untouched', async () => {
  await enq([{ clip_name: 'short_01', channel_id: chA }]);
  process.env.RUN_BUDGET_MS = '-100000';
  const r = await call(posts, { body: { action: 'run' } });
  assert.equal(r.body.stopped, 'time_budget'); assert.equal(rows()[0].status, 'queued'); assert.equal(rows()[0].attempts, 0);
});
