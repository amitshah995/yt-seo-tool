// Local mock: portal.html + contract endpoints (in-memory). Sirf testing/screenshots ke liye.
// Run: node tests/shorts-seo/mock-server.js [port]   (password: test)
// Control: GET /__mock/worker?online=0|1   GET /__mock/state
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = +process.argv[2] || 8787, ROOT = path.join(__dirname, '..', '..');
const now = Date.now(), iso = m => new Date(now - m * 60000).toISOString(), id = () => Math.random().toString(16).slice(2, 10) + '-0000-4000-8000-' + Math.random().toString(16).slice(2, 14);

const brands = [
  { id: 'b1', name: 'Asort', rules: 'Koi guarantee nahi. Simple Hinglish.', created_at: iso(900) },
  { id: 'b2', name: 'Dr Ashish Khare', rules: 'Koi medical claim ya result guarantee nahi.', created_at: iso(800) },
];
const channels = [
  { id: 'c1', brand_id: 'b1', yt_channel_id: 'UCa1', title: 'Asort Real Estate', status: 'connected' },
  { id: 'c2', brand_id: 'b1', yt_channel_id: 'UCa2', title: 'Asort Gurgaon Homes', status: 'connected' },
  { id: 'c3', brand_id: 'b2', yt_channel_id: 'UCd1', title: 'Dr Ashish Khare', status: 'connected' },
  { id: 'c4', brand_id: 'b2', yt_channel_id: 'UCd2', title: 'Dr Khare Clinic Tips', status: 'needs_reauth' },
];
const HOSTILE = '<img src=x onerror="window.__xss=1">';
const mkShorts = (jid, n) => Array.from({ length: n }, (_, i) => ({
  index: i + 1, clip_name: 'short_0' + (i + 1), file: 'ShortsTool/' + jid + '/short_0' + (i + 1) + '.mp4', start: 10 + i * 70, end: 55 + i * 70, duration: 45 + i,
  hook: 'RERA pehle', title: i === 0 ? HOSTILE + ' Flat lene se pehle RERA' : 'Gurgaon flat tip ' + (i + 1),
  description: 'Flat kharidne se pehle ye check karo.\nBuilder ka record dekho.\nAap kya dekhte ho?', hashtags: ['#GurgaonRealEstate', '#RERA', '#Shorts'], tags: ['gurgaon flat', 'rera'],
}));
const jobs = [
  { id: 'j1', brand: 'Asort', project: 'ShortsTool', source_path: 'ShortsTool/inbox/episode12.mp4', num_shorts: 5, language: 'hi', caption_script: 'roman', layout: 'blurfit', status: 'done', attempts: 1, progress: '', error: null, created_at: iso(120), output: { folder: 'ShortsTool/j1', shorts: mkShorts('j1', 5) } },
  { id: 'j2', brand: 'Dr Ashish Khare', project: 'ShortsTool', source_path: 'ShortsTool/inbox/skin-care-podcast.mp4', num_shorts: 8, language: 'hi', caption_script: 'roman', layout: 'crop', status: 'processing', attempts: 1, progress: 'Clip 3/8 ban rahi hai', error: null, created_at: iso(15), output: null },
  { id: 'j3', brand: 'Asort', project: 'ShortsTool', source_path: 'ShortsTool/inbox/ep13.mp4', num_shorts: 3, language: 'en', caption_script: 'native', layout: 'blurfit', status: 'queued', attempts: 0, progress: '', error: null, created_at: iso(5), output: null },
  { id: 'j4', brand: 'Asort', project: 'ShortsTool', source_path: 'ShortsTool/inbox/broken.mp4', num_shorts: 4, language: 'hi', caption_script: 'roman', layout: 'blurfit', status: 'failed', attempts: 3, progress: '', error: 'FileNotFoundError: video Drive mein nahi mila ' + HOSTILE, created_at: iso(300), output: null },
];
let posts = [
  { id: 'p1', job_id: 'j1', clip_name: 'short_01', channel_id: 'c1', title: 'Flat lene se pehle RERA', privacy: 'private', publish_at: new Date(now + 3600e3).toISOString(), status: 'queued', yt_video_id: null, error: null, created_at: iso(30) },
  { id: 'p2', job_id: 'j1', clip_name: 'short_02', channel_id: 'c2', title: 'Gurgaon flat tip 2', privacy: 'private', publish_at: null, status: 'uploaded', yt_video_id: 'dQw4w9WgXcQ', error: null, created_at: iso(60) },
  { id: 'p3', job_id: 'j1', clip_name: 'short_03', channel_id: 'c1', title: 'Gurgaon flat tip 3', privacy: 'private', publish_at: null, status: 'failed', yt_video_id: null, error: 'quota exceeded', created_at: iso(50) },
];
let workerOnline = true;
const log = [];

const ok = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
function handle(name, b, res) {
  const a = b.action;
  if (name === 'jobs') {
    if (a === 'worker') return ok(res, 200, { online: workerOnline, workers: [{ worker_id: 'colab-x', last_seen: iso(1), info: {} }] });
    if (a === 'list') return ok(res, 200, { jobs });
    if (a === 'create') { const j = { id: id(), brand: b.brand, project: b.project || 'ShortsTool', source_path: b.source_path, num_shorts: b.num_shorts || 5, language: b.language || 'hi', caption_script: b.caption_script || 'roman', layout: b.layout || 'blurfit', status: 'queued', attempts: 0, progress: '', error: null, created_at: new Date().toISOString(), output: null, brand_rules: b.brand_rules }; jobs.push(j); return ok(res, 200, { job: j }); }
    if (a === 'retry' || a === 'cancel') { const j = jobs.find(x => x.id === b.id); if (!j) return ok(res, 404, { error: 'job nahi mili' }); if (a === 'retry') { j.status = 'queued'; j.attempts = 0; j.error = null; } else { j.status = 'failed'; j.error = 'cancelled'; } return ok(res, 200, { job: j }); }
  }
  if (name === 'brands') {
    if (a === 'list') return ok(res, 200, { brands });
    if (a === 'upsert') { let x = brands.find(y => y.id === b.id || y.name === b.name); if (!x) { x = { id: id(), created_at: new Date().toISOString() }; brands.push(x); } x.name = b.name; x.rules = b.rules ?? x.rules ?? ''; return ok(res, 200, { brand: x }); }
    if (a === 'delete') { const i = brands.findIndex(y => y.id === b.id); if (i >= 0) brands.splice(i, 1); return ok(res, 200, { ok: true }); }
  }
  if (name === 'channels') {
    if (a === 'list') return ok(res, 200, { channels });
    if (a === 'remove') { const i = channels.findIndex(y => y.id === b.id); if (i >= 0) channels.splice(i, 1); return ok(res, 200, { ok: true }); }
  }
  if (name === 'posts') {
    if (a === 'list') return ok(res, 200, { posts });
    if (a === 'enqueue') { log.push(b); for (const it of b.items) posts.push({ id: id(), job_id: b.job_id, clip_name: it.clip_name, channel_id: it.channel_id, title: it.title, privacy: it.privacy || 'private', publish_at: it.publish_at || null, status: 'queued', yt_video_id: null, error: null, created_at: new Date().toISOString() }); return ok(res, 200, { queued: b.items.length }); }
    if (a === 'retry' || a === 'cancel') { const p = posts.find(x => x.id === b.id); if (p) { p.status = a === 'retry' ? 'queued' : 'cancelled'; p.error = null; } return ok(res, 200, { ok: true }); }
    if (a === 'run') { log.push(b); return ok(res, 200, { processed: 0 }); }
  }
  if (name === 'shorts-seo') { log.push(b); return ok(res, 200, { title: 'Naya angle: RERA ka sach', description: 'x', hashtags: ['#Shorts'], tags: [] }); }
  ok(res, 400, { error: 'bad action' });
}

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/__mock/worker') { workerOnline = u.searchParams.get('online') !== '0'; return ok(res, 200, { workerOnline }); }
  if (u.pathname === '/__mock/state') return ok(res, 200, { jobs, posts, log });
  if (u.pathname === '/api/oauth-start') { res.writeHead(302, { Location: '/portal.html?connected=' + (u.searchParams.get('kind') || 'youtube') }); return res.end(); }
  if (u.pathname.startsWith('/api/')) {
    let body = ''; req.on('data', d => body += d); req.on('end', () => {
      if (req.headers['x-app-password'] !== 'test') return ok(res, 401, { error: 'Unauthorized' });
      try { handle(u.pathname.slice(5), body ? JSON.parse(body) : {}, res); } catch (e) { ok(res, 500, { error: String(e) }); }
    }); return;
  }
  const f = path.join(ROOT, u.pathname === '/' ? 'portal.html' : u.pathname);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('nahi mila'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain' }); res.end(fs.readFileSync(f));
}).listen(PORT, () => console.log('mock on http://localhost:' + PORT));
