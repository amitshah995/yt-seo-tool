// Portal ka pure logic test. Run: node --test tests/shorts-seo/portal.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync(new URL('../../portal.html', import.meta.url), 'utf8');
const m = /\/\* PURE-START \*\/([\s\S]*?)\/\* PURE-END \*\//.exec(html);
assert.ok(m, 'PURE block nahi mila');
const P = new Function(m[1] + '; return {statusLabel,toLocalInput,localInputToISO,defaultStart,autoSpread,fmtDur,basename,safeUrl,shortsOf,clipCopyText,jobCounts,pick,ytUrl,ago};')();

const withTZ = async (tz, fn) => { const old = process.env.TZ; process.env.TZ = tz; try { await fn(); } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; } };
const clips = n => Array.from({ length: n }, (_, i) => ({ clip_name: 'short_0' + (i + 1) }));
const local = d => P.toLocalInput(d);

test('statusLabel: job aur post, unknown status crash nahi', () => {
  assert.deepEqual(P.statusLabel('job', 'done'), { text: 'Ready', cls: 'ok' });
  assert.equal(P.statusLabel('job', 'failed').cls, 'bad');
  assert.equal(P.statusLabel('post', 'uploaded').cls, 'ok');
  assert.equal(P.statusLabel('post', 'cancelled').cls, 'idle');
  assert.deepEqual(P.statusLabel('job', 'weird'), { text: 'weird', cls: 'idle' });
  assert.deepEqual(P.statusLabel('job', undefined), { text: '?', cls: 'idle' });
});

test('localInputToISO: local time ko sahi UTC mein badalta hai (IST aur New York)', async () => {
  await withTZ('Asia/Kolkata', () => assert.equal(P.localInputToISO('2026-12-23T09:00'), '2026-12-23T03:30:00.000Z'));
  await withTZ('America/New_York', () => assert.equal(P.localInputToISO('2026-12-23T09:00'), '2026-12-23T14:00:00.000Z'));
  assert.equal(P.localInputToISO(''), null);
  assert.equal(P.localInputToISO('kal subah'), null);
  assert.equal(P.localInputToISO('2026-13-45T99:99'), null);
});

test('toLocalInput <-> localInputToISO round trip', async () => {
  for (const tz of ['Asia/Kolkata', 'America/New_York', 'Pacific/Auckland']) {
    await withTZ(tz, () => {
      const d = new Date(2026, 5, 7, 18, 45);
      assert.equal(local(d), '2026-06-07T18:45');
      assert.equal(P.localInputToISO(local(d)), d.toISOString());
    });
  }
});

test('defaultStart: agla din subah 9 baje (local)', async () => {
  await withTZ('Asia/Kolkata', () => { assert.equal(local(P.defaultStart(new Date(2026, 11, 22, 23, 30))), '2026-12-23T09:00'); });
  await withTZ('Asia/Kolkata', () => { assert.equal(local(P.defaultStart(new Date(2026, 11, 31, 10, 0))), '2027-01-01T09:00'); });
});

test('autoSpread roundrobin: clips channels par barabar, har channel mein roz perDay', async () => {
  await withTZ('Asia/Kolkata', () => {
    const out = P.autoSpread({ clips: clips(5), channelIds: ['A', 'B'], start: new Date(2026, 11, 23, 9, 0), perDay: 2, gapMinutes: 180, mode: 'roundrobin' });
    assert.deepEqual(out.map(o => o.channel_id), ['A', 'B', 'A', 'B', 'A']);
    assert.deepEqual(out.map(o => local(o.when)), [
      '2026-12-23T09:00',  // A k=0
      '2026-12-23T09:00',  // B k=0
      '2026-12-23T12:00',  // A k=1 (gap 180)
      '2026-12-23T12:00',  // B k=1
      '2026-12-24T09:00',  // A k=2 -> agla din
    ]);
    assert.equal(new Set(out.map(o => o.channel_id + '|' + o.clip_name)).size, out.length);  // koi duplicate nahi
  });
});

test('autoSpread all: har clip har channel par, par har channel ka apna schedule', async () => {
  await withTZ('Asia/Kolkata', () => {
    const out = P.autoSpread({ clips: clips(2), channelIds: ['A', 'B'], start: new Date(2026, 11, 23, 9, 0), perDay: 1, gapMinutes: 60, mode: 'all' });
    assert.equal(out.length, 4);
    const a = out.filter(o => o.channel_id === 'A').map(o => local(o.when));
    assert.deepEqual(a, ['2026-12-23T09:00', '2026-12-24T09:00']);
    assert.equal(new Set(out.map(o => o.clip_name + o.channel_id)).size, 4);
  });
});

test('autoSpread: DST ke din bhi local ghanta wahi rehta hai (New York, 8 March 2026)', async () => {
  await withTZ('America/New_York', () => {
    const out = P.autoSpread({ clips: clips(3), channelIds: ['A'], start: new Date(2026, 2, 7, 9, 0), perDay: 1, gapMinutes: 0, mode: 'roundrobin' });
    assert.deepEqual(out.map(o => local(o.when)), ['2026-03-07T09:00', '2026-03-08T09:00', '2026-03-09T09:00']);
    assert.equal(out[0].when.toISOString(), '2026-03-07T14:00:00.000Z');   // EST
    assert.equal(out[1].when.toISOString(), '2026-03-08T13:00:00.000Z');   // EDT (offset badla)
  });
});

test('autoSpread: kharab input safe', () => {
  assert.deepEqual(P.autoSpread({ clips: [], channelIds: ['A'], start: new Date() }), []);
  assert.deepEqual(P.autoSpread({ clips: clips(2), channelIds: [], start: new Date() }), []);
  const out = P.autoSpread({ clips: clips(3), channelIds: ['A'], start: new Date(2026, 0, 1, 9), perDay: 0, gapMinutes: -5 });
  assert.equal(out.length, 3);                                              // perDay 0 -> 1
  assert.deepEqual(out.map(o => o.when.getDate()), [1, 2, 3]);
  const out2 = P.autoSpread({ clips: clips(1), channelIds: ['A'], start: '2026-01-01T09:00:00' });
  assert.equal(out2.length, 1);                                              // string start bhi chalta hai
});

test('safeUrl: sirf http(s)', () => {
  assert.equal(P.safeUrl('https://colab.research.google.com/x'), 'https://colab.research.google.com/x');
  assert.equal(P.safeUrl('javascript:alert(1)'), '');
  assert.equal(P.safeUrl('data:text/html,<script>'), '');
  assert.equal(P.safeUrl(''), '');
  assert.equal(P.safeUrl(null), '');
});

test('chhote helpers', () => {
  assert.equal(P.fmtDur(45.4), '45s'); assert.equal(P.fmtDur(125), '2m 05s'); assert.equal(P.fmtDur(undefined), '0s');
  assert.equal(P.basename('ShortsTool/inbox/ep1.mp4'), 'ep1.mp4'); assert.equal(P.basename(null), '');
  assert.deepEqual(P.shortsOf({ output: { shorts: [1, 2] } }), [1, 2]); assert.deepEqual(P.shortsOf({ output: null }), []); assert.deepEqual(P.shortsOf(null), []);
  assert.equal(P.clipCopyText({ title: 'T', description: 'D1\nD2', hashtags: ['#a', '#Shorts'] }), 'T\n\nD1\nD2\n\n#a #Shorts');
  assert.deepEqual(P.jobCounts([{ status: 'queued' }, { status: 'queued' }, { status: 'processing' }, { status: 'done' }]), { queued: 2, processing: 1 });
  assert.deepEqual(P.pick({ jobs: [1] }, 'jobs'), [1]); assert.deepEqual(P.pick([2], 'jobs'), [2]); assert.deepEqual(P.pick({ error: 'x' }, 'jobs'), []); assert.deepEqual(P.pick(null, 'x'), []);
  assert.equal(P.ytUrl('dQw4w9WgXcQ'), 'https://www.youtube.com/shorts/dQw4w9WgXcQ'); assert.equal(P.ytUrl('"><script>'), ''); assert.equal(P.ytUrl(null), '');
  const t = Date.parse('2026-12-22T10:00:00Z');
  assert.equal(P.ago('2026-12-22T09:30:00Z', t), '30 min pehle'); assert.equal(P.ago('2026-12-22T10:00:00Z', t), 'abhi');
  assert.equal(P.ago('2026-12-20T10:00:00Z', t), '2 din pehle'); assert.equal(P.ago('nonsense', t), '');
});

test('portal.html mein innerHTML ka istemal nahi (XSS safe builder)', () => {
  const code = html.replace(/<script id="pure">[\s\S]*?<\/script>/, '');
  assert.ok(!/\.innerHTML|insertAdjacentHTML|document\.write|outerHTML/.test(code), 'innerHTML mila');
});
