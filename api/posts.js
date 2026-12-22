// POST /api/posts  {action:'enqueue'|'list'|'retry'|'cancel'|'run', ...}  (header x-app-password)
//
// publish_at = YouTube-side schedule: video abhi upload hota hai (private) aur YouTube us time par public karta hai.
// `run` queued posts ko order mein upload karta hai. Vercel time limit ke liye:
//   - max posts per run: default 3, cap 10
//   - RUN_BUDGET_MS (default 200000): is ke baad naya upload start nahi hota
//   - chalte hue upload ko RUN_BUDGET_MS + 60000 tak ki deadline milti hai (Hobby limit 300s)
// Cron/portal button `run` ko baar-baar call kare, jab tak queued_left 0 na ho.
import { sb, rpc, guard, fail } from './_lib/common.js';
import { decrypt } from './_lib/crypto.js';
import {
  GoogleError, refreshAccessToken, resolveDrivePath, uploadVideo, buildVideoResource,
} from './_lib/google.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIVACY = ['private', 'unlisted', 'public'];
const STATUSES = ['queued', 'uploading', 'uploaded', 'failed', 'cancelled'];
const MAX_ATTEMPTS = 3;
const iso = () => new Date().toISOString();
const short = e => String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 300);
const bad = (res, msg) => fail(res, msg, 400);

const withHashtags = (desc, tags) => {
  const h = (Array.isArray(tags) ? tags : []).filter(t => typeof t === 'string' && t.trim());
  const base = String(desc || '').trim();
  return h.length && !h.every(t => base.includes(t)) ? `${base}\n\n${h.join(' ')}`.trim() : base;
};

// ---------------- enqueue ----------------
async function enqueue(b, res) {
  if (!UUID.test(b.job_id || '')) return bad(res, 'job_id galat hai');
  const items = b.items;
  if (!Array.isArray(items) || !items.length || items.length > 100) return bad(res, 'items 1 se 100 ke beech hone chahiye');

  const jobs = await sb(`clip_jobs?id=eq.${b.job_id}&select=id,status,output`);
  const job = jobs && jobs[0];
  if (!job) return fail(res, 'Job nahi mili', 404);
  if (job.status !== 'done') return bad(res, `Job abhi '${job.status}' hai, 'done' hone par hi post queue kar sakte hain`);
  const shorts = Array.isArray(job.output?.shorts) ? job.output.shorts : [];
  const byName = new Map(shorts.map(s => [s.clip_name, s]));

  const channelIds = [...new Set(items.map(i => i && i.channel_id))];
  if (channelIds.some(id => !UUID.test(id || ''))) return bad(res, 'channel_id galat hai');
  const chans = await sb(`channels?id=in.(${channelIds.join(',')})&select=id,status,title`);
  const chById = new Map((chans || []).map(c => [c.id, c]));

  const now = Date.now();
  const rows = [], seen = new Set();
  for (const [n, it] of items.entries()) {
    const at = `items[${n}]`;
    const s = byName.get(it.clip_name);
    if (!s) return bad(res, `${at}: clip '${it.clip_name}' is job ke output mein nahi hai`);
    const ch = chById.get(it.channel_id);
    if (!ch) return bad(res, `${at}: channel nahi mila`);
    if (ch.status !== 'connected') return bad(res, `${at}: channel '${ch.title}' ${ch.status} hai, pehle dobara connect karein`);
    const key = `${it.clip_name}|${it.channel_id}`;
    if (seen.has(key)) return bad(res, `${at}: ye clip is channel ke liye payload mein do baar hai`);
    seen.add(key);

    let publish_at = null;
    if (it.publish_at != null && it.publish_at !== '') {
      const t = Date.parse(it.publish_at);
      if (typeof it.publish_at !== 'string' || Number.isNaN(t)) return bad(res, `${at}: publish_at ISO date hona chahiye`);
      if (t <= now) return bad(res, `${at}: publish_at future mein hona chahiye`);
      publish_at = new Date(t).toISOString();
    }
    const privacy = it.privacy ?? 'private';
    if (!PRIVACY.includes(privacy)) return bad(res, `${at}: privacy private/unlisted/public mein se ho`);
    if (publish_at && privacy !== 'private') return bad(res, `${at}: publish_at ke saath privacy 'private' hi hoti hai (YouTube us time par khud public karega)`);

    const title = typeof it.title === 'string' ? it.title.trim() : (s.title || '').trim();
    if (!title) return bad(res, `${at}: title khali hai`);
    if (Array.from(title).length > 100) return bad(res, `${at}: title 100 characters se chhota hona chahiye`);
    const description = typeof it.description === 'string' ? it.description : withHashtags(s.description, s.hashtags);
    const tags = Array.isArray(it.tags) ? it.tags.filter(t => typeof t === 'string') : (Array.isArray(s.tags) ? s.tags : []);
    if (typeof s.file !== 'string' || !s.file || s.file.split('/').includes('..')) return bad(res, `${at}: clip ka drive path galat hai`);

    rows.push({ job_id: job.id, clip_name: it.clip_name, drive_path: s.file, channel_id: it.channel_id, title, description, tags, privacy, publish_at });
  }

  // Pehle se queue mein? (unique job_id+clip_name+channel_id)
  const existing = await sb(`post_queue?job_id=eq.${job.id}&channel_id=in.(${channelIds.join(',')})&select=clip_name,channel_id,status`);
  const dup = rows.filter(r => (existing || []).some(e => e.clip_name === r.clip_name && e.channel_id === r.channel_id));
  if (dup.length) {
    const list = dup.map(d => `${d.clip_name} -> ${chById.get(d.channel_id).title}`).join(', ');
    return fail(res, `Ye pehle se queue mein hain: ${list}. Failed/cancelled ho to 'retry' use karein.`, 409);
  }
  try {
    const inserted = await sb('post_queue', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(rows) });
    return res.json({ posts: inserted });
  } catch (e) {
    if (/23505|duplicate key/i.test(String(e.message))) return fail(res, "Koi clip is channel par pehle se queue mein hai (kisi aur request ne abhi daali). 'list' dekhein.", 409);
    throw e;
  }
}

// ---------------- list / retry / cancel ----------------
async function list(b, res) {
  let q = 'post_queue?select=*,channels(title)&order=created_at.desc&limit=200';
  if (b.job_id != null) { if (!UUID.test(b.job_id)) return bad(res, 'job_id galat hai'); q += `&job_id=eq.${b.job_id}`; }
  if (b.status != null) { if (!STATUSES.includes(b.status)) return bad(res, 'status galat hai'); q += `&status=eq.${b.status}`; }
  const rows = await sb(q);
  return res.json({ posts: (rows || []).map(({ channels, ...p }) => ({ ...p, channel_title: channels?.title || null })) });
}

async function transition(b, res, from, patch, what) {
  if (!UUID.test(b.id || '')) return bad(res, 'id galat hai');
  const r = await sb(`post_queue?id=eq.${b.id}&status=in.(${from.join(',')})`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ ...patch, updated_at: iso() }),
  });
  if (!r || !r.length) return fail(res, `${what} nahi ho sakta (post nahi mili ya status ${from.join('/')} nahi hai)`, 409);
  return res.json({ post: r[0] });
}

// ---------------- run ----------------
async function patchPost(id, patch) {
  await sb(`post_queue?id=eq.${id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ ...patch, updated_at: iso() }) });
}

async function run(b, res) {
  const max = Math.min(10, Math.max(1, parseInt(b.max, 10) || 3));
  const budget = Number(process.env.RUN_BUDGET_MS) || 200000;
  const started = Date.now();

  const dc = await sb('drive_connection?id=eq.1&select=refresh_token_enc');
  if (!dc || !dc[0]) return bad(res, 'Drive connect nahi hai (portal se Drive connect karein)');

  const ctx = { drive: null, chan: new Map() };
  const out = { uploaded: [], failed: [], requeued: [], stopped: 'max' };
  const lastError = new Map(); // post id -> pichli failure ka message (claim SQL error ko null kar deta hai)

  for (let i = 0; i < max; i++) {
    if (Date.now() - started > budget) { out.stopped = 'time_budget'; break; }
    const rows = await rpc('claim_next_post', { p_stale_minutes: 30, p_max_attempts: MAX_ATTEMPTS });
    const post = rows && rows[0];
    if (!post) { out.stopped = 'queue_empty'; break; }

    // Pichle failure ke baad wahi post phir head par: isse hot-loop hota. Attempt wapas karke run rok do.
    if (lastError.has(post.id)) {
      await patchPost(post.id, { status: 'queued', attempts: Math.max(0, post.attempts - 1), error: lastError.get(post.id), locked_at: null });
      out.stopped = 'retry_later';
      break;
    }

    try {
      const ytId = await uploadPost(post, dc[0], ctx, started + budget + 60000);
      await patchPost(post.id, { status: 'uploaded', yt_video_id: ytId, error: null, locked_at: null });
      out.uploaded.push({ id: post.id, yt_video_id: ytId });
    } catch (e) {
      const g = e instanceof GoogleError ? e : new GoogleError(short(e), { code: 'retryable' });
      const msg = short(g);
      // Run-level problems: post ko bina attempt jalaye wapas queue mein, run roko.
      if (g.code === 'quota' || (g.code === 'invalid_grant' && g.scope === 'drive')) {
        await patchPost(post.id, { status: 'queued', attempts: Math.max(0, post.attempts - 1), error: msg, locked_at: null });
        out.requeued.push({ id: post.id, error: msg });
        out.stopped = g.code === 'quota' ? 'quota_exceeded' : 'drive_reauth';
        out.error = g.code === 'quota' ? 'YouTube API daily quota khatam, kal dobara try karein' : 'Drive ka token expire ho gaya, portal se Drive dobara connect karein';
        break;
      }
      const final = g.permanent || post.attempts >= MAX_ATTEMPTS;
      lastError.set(post.id, msg);
      await patchPost(post.id, { status: final ? 'failed' : 'queued', error: msg, locked_at: null });
      (final ? out.failed : out.requeued).push({ id: post.id, error: msg });
    }
  }

  const left = await sb('post_queue?status=eq.queued&select=id&limit=1000');
  return res.json({ ...out, queued_left: (left || []).length, ms: Date.now() - started });
}

async function uploadPost(post, driveRow, ctx, deadline) {
  const chRows = await sb(`channels?id=eq.${post.channel_id}&select=id,status,refresh_token_enc`);
  const ch = chRows && chRows[0];
  if (!ch) throw new GoogleError('Channel hata di gayi hai', { code: 'bad_request', permanent: true });
  if (ch.status !== 'connected') throw new GoogleError('Channel ko portal se dobara connect karein', { code: 'invalid_grant', permanent: true });

  // Tokens run ke andar cache (har post par refresh nahi)
  if (!ctx.drive) {
    try { ctx.drive = await refreshAccessToken(decrypt(driveRow.refresh_token_enc)); }
    catch (e) { if (e instanceof GoogleError && e.code === 'invalid_grant') e.scope = 'drive'; throw e; }
  }
  let ytToken = ctx.chan.get(ch.id);
  if (!ytToken) {
    try { ytToken = await refreshAccessToken(decrypt(ch.refresh_token_enc)); }
    catch (e) {
      if (e instanceof GoogleError && e.code === 'invalid_grant') {
        await sb(`channels?id=eq.${ch.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'needs_reauth', updated_at: iso() }) });
        throw new GoogleError('Channel ka token expire/revoke ho gaya, portal se channel dobara connect karein', { code: 'invalid_grant', permanent: true });
      }
      throw e;
    }
    ctx.chan.set(ch.id, ytToken);
  }

  const file = await resolveDrivePath(ctx.drive, post.drive_path);
  const resource = buildVideoResource({
    title: post.title, description: post.description, tags: post.tags,
    privacy: post.privacy, publishAt: post.publish_at,
  });
  return uploadVideo({ accessToken: ytToken, driveToken: ctx.drive, fileId: file.id, size: file.size, resource, deadline });
}

// ---------------- handler ----------------
export default async function handler(req, res) {
  if (!guard(req, res)) return;
  const b = req.body || {};
  try {
    switch (b.action) {
      case 'enqueue': return await enqueue(b, res);
      case 'list': return await list(b, res);
      case 'retry': return await transition(b, res, ['failed', 'cancelled'], { status: 'queued', attempts: 0, error: null, locked_at: null }, 'Retry');
      case 'cancel': return await transition(b, res, ['queued'], { status: 'cancelled' }, 'Cancel');
      case 'run': return await run(b, res);
      default: return bad(res, 'bad action');
    }
  } catch (e) { return fail(res, e); }
}
