// Run: node --test tests/api-jobs/
// Supabase/PostgREST ka chhota in-memory emulator (global fetch mock). Real PostgREST par test nahi hua.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'service-key-for-tests';
process.env.APP_PASSWORD = 'pw';

const jobs = (await import('../../api/jobs.js')).default;
const brands = (await import('../../api/brands.js')).default;

const COLS = {
  clip_jobs: ['id', 'brand', 'project', 'source_path', 'num_shorts', 'language', 'caption_script', 'caption_style', 'layout', 'brand_rules',
    'status', 'attempts', 'worker_id', 'locked_at', 'progress', 'error', 'output', 'created_at', 'updated_at'],
  brands: ['id', 'name', 'rules', 'created_at'],
  worker_heartbeat: ['worker_id', 'last_seen', 'info'],
};
const RESERVED = new Set(['select', 'order', 'limit', 'on_conflict']);
let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

function makeDb() {
  const db = { clip_jobs: [], brands: [], worker_heartbeat: [], calls: [] };
  const resp = (code, body) => new Response(body === undefined ? '' : JSON.stringify(body), { status: code });

  globalThis.fetch = async (url, opt = {}) => {
    const u = new URL(url);
    const method = opt.method || 'GET';
    const headers = opt.headers || {};
    db.calls.push({ method, url: String(url), body: opt.body ? JSON.parse(opt.body) : undefined, headers });
    assert.equal(headers.apikey, 'service-key-for-tests');
    const table = u.pathname.replace('/rest/v1/', '');
    if (!COLS[table]) return resp(404, { message: 'no such table' });
    // PostgREST: unknown query key = filter on a column; unknown column => 400
    let rows = db[table];
    for (const [k, v] of u.searchParams) {
      if (RESERVED.has(k)) continue;
      if (!COLS[table].includes(k)) return resp(400, { message: `column ${k} does not exist` });
      let m;
      if ((m = /^eq\.(.*)$/s.exec(v))) rows = rows.filter(r => String(r[k]) === m[1]);
      else if ((m = /^in\.\((.*)\)$/s.exec(v))) { const set = m[1].split(','); rows = rows.filter(r => set.includes(String(r[k]))); }
      else return resp(400, { message: 'bad operator' });
    }
    const keyOf = r => r;
    if (method === 'GET') {
      let out = [...rows];
      const order = u.searchParams.get('order');
      if (order) { const [c, d] = order.split('.'); out.sort((a, b) => (a[c] > b[c] ? 1 : -1) * (d === 'desc' ? -1 : 1)); }
      const lim = u.searchParams.get('limit');
      if (lim) out = out.slice(0, Number(lim));
      return resp(200, out.map(keyOf));
    }
    if (method === 'POST') {
      const body = JSON.parse(opt.body);
      for (const k of Object.keys(body)) if (!COLS[table].includes(k)) return resp(400, { message: `column ${k} does not exist` });
      if (table === 'brands' && u.searchParams.get('on_conflict') === 'name') {
        const ex = db.brands.find(r => r.name === body.name);
        if (ex) { Object.assign(ex, body); return resp(201, [ex]); }
      }
      const row = table === 'clip_jobs'
        ? { id: uid(), brand: '', project: 'ShortsTool', num_shorts: 5, language: 'hi', caption_script: 'roman', layout: 'blurfit',
            brand_rules: '', status: 'queued', attempts: 0, worker_id: null, locked_at: null, progress: '', error: null, output: null,
            created_at: new Date(Date.now() + seq).toISOString(), updated_at: new Date().toISOString(), ...body }
        : { id: uid(), created_at: new Date().toISOString(), ...body };
      db[table].push(row);
      return resp(201, [row]);
    }
    if (method === 'PATCH') {
      const body = JSON.parse(opt.body);
      rows.forEach(r => Object.assign(r, body));
      return resp(200, rows);
    }
    if (method === 'DELETE') {
      db[table] = db[table].filter(r => !rows.includes(r));
      return resp(200, rows);
    }
    return resp(405, {});
  };
  return db;
}

function call(handler, body, { method = 'POST', password = 'pw' } = {}) {
  return new Promise(resolve => {
    const req = { method, headers: password === null ? {} : { 'x-app-password': password }, body };
    const res = {
      code: 200,
      status(c) { this.code = c; return this; },
      json(o) { resolve({ code: this.code, body: o }); return this; },
    };
    Promise.resolve(handler(req, res)).catch(e => resolve({ code: 'THROWN', body: String(e) }));
  });
}

const J = b => call(jobs, b);
const B = b => call(brands, b);
const okSource = { action: 'create', brand: 'Asort', source_path: 'ShortsTool/inbox/ep1.mp4' };

test('auth: missing/wrong password and wrong method', async () => {
  makeDb();
  for (const h of [jobs, brands]) {
    assert.equal((await call(h, { action: 'list' }, { password: null })).code, 401);
    assert.equal((await call(h, { action: 'list' }, { password: 'nope' })).code, 401);
    assert.equal((await call(h, { action: 'list' }, { method: 'GET' })).code, 405);
  }
});

test('auth: APP_PASSWORD env unset => always 401', async () => {
  makeDb();
  const keep = process.env.APP_PASSWORD;
  delete process.env.APP_PASSWORD;
  assert.equal((await J({ action: 'list' })).code, 401);
  process.env.APP_PASSWORD = keep;
});

test('body: missing / array / bad JSON string / unknown action / prototype keys', async () => {
  makeDb();
  assert.equal((await J(undefined)).code, 400);
  assert.equal((await J([1])).code, 400);
  assert.equal((await J('{not json')).code, 400);
  assert.equal((await J({ action: 'nope' })).code, 400);
  assert.equal((await J({ action: 'constructor' })).code, 400);
  assert.equal((await J({ action: '__proto__' })).code, 400);
  assert.equal((await J('{"action":"list"}')).code, 200); // string JSON body bhi chalti hai
});

test('create: happy path with defaults', async () => {
  const db = makeDb();
  const r = await J(okSource);
  assert.equal(r.code, 200);
  const j = r.body.job;
  assert.equal(j.status, 'queued');
  assert.equal(j.num_shorts, 5);
  assert.equal(j.language, 'hi');
  assert.equal(j.caption_script, 'roman');
  assert.equal(j.layout, 'blurfit');
  assert.equal(j.caption_style, 'hormozi');
  assert.equal(j.project, 'ShortsTool');
  const post = db.calls.find(c => c.method === 'POST');
  assert.deepEqual(Object.keys(post.body).sort(),
    ['brand', 'brand_rules', 'caption_script', 'caption_style', 'language', 'layout', 'num_shorts', 'project', 'source_path']);
  assert.match(post.headers.Prefer, /return=representation/);
});

test('create: custom values, numeric string num_shorts, language lowercased', async () => {
  makeDb();
  const r = await J({ ...okSource, project: 'Dr Ashish_Khare-1.0', num_shorts: '12', language: ' EN ', caption_script: 'native', caption_style: 'pill', layout: 'crop', brand_rules: 'koi guarantee nahi' });
  assert.equal(r.code, 200);
  assert.equal(r.body.job.num_shorts, 12);
  assert.equal(r.body.job.language, 'en');
  assert.equal(r.body.job.layout, 'crop');
  assert.equal(r.body.job.caption_style, 'pill');
  assert.equal(r.body.job.brand_rules, 'koi guarantee nahi');
  assert.equal(r.body.job.project, 'Dr Ashish_Khare-1.0');
});

test('create: brand_rules fallback from brands table (and explicit rules win)', async () => {
  const db = makeDb();
  db.brands.push({ id: uid(), name: 'Dr Ashish Khare', rules: 'Medical claim nahi', created_at: '' });
  const a = await J({ action: 'create', brand: 'Dr Ashish Khare', source_path: 'a/b.mp4' });
  assert.equal(a.body.job.brand_rules, 'Medical claim nahi');
  const b = await J({ action: 'create', brand: 'Dr Ashish Khare', source_path: 'a/b.mp4', brand_rules: 'mera rule' });
  assert.equal(b.body.job.brand_rules, 'mera rule');
  const c = await J({ action: 'create', brand: 'Unknown Brand', source_path: 'a/b.mp4' });
  assert.equal(c.body.job.brand_rules, '');
  // brand lookup URL encoded: injection through brand name must not add query params
  db.calls.length = 0;
  const d = await J({ action: 'create', brand: 'x&select=*&rules=eq.1', source_path: 'a/b.mp4' });
  assert.equal(d.code, 200);
  const lookup = db.calls.find(c2 => c2.url.includes('/brands?'));
  assert.equal(new URL(lookup.url).searchParams.get('name'), 'eq.x&select=*&rules=eq.1');
  assert.equal([...new URL(lookup.url).searchParams.keys()].join(','), 'name,select,limit');
});

test('create: validation rejections (400, nothing written)', async () => {
  const db = makeDb();
  const bad = [
    { action: 'create' },
    { ...okSource, source_path: '' },
    { ...okSource, source_path: '   ' },
    { ...okSource, source_path: 123 },
    { ...okSource, source_path: '/etc/passwd' },
    { ...okSource, source_path: '../secret.mp4' },
    { ...okSource, source_path: 'a/../b.mp4' },
    { ...okSource, source_path: 'a/./b.mp4' },
    { ...okSource, source_path: 'a//b.mp4' },
    { ...okSource, source_path: 'a\\b.mp4' },
    { ...okSource, source_path: 'a\u0000b.mp4' },
    { ...okSource, source_path: 'x'.repeat(501) },
    { ...okSource, num_shorts: 0 },
    { ...okSource, num_shorts: 51 },
    { ...okSource, num_shorts: 2.5 },
    { ...okSource, num_shorts: '5; drop' },
    { ...okSource, num_shorts: -1 },
    { ...okSource, num_shorts: [5] },
    { ...okSource, language: 'hindi' },
    { ...okSource, language: 'h' },
    { ...okSource, language: 'h1' },
    { ...okSource, language: 5 },
    { ...okSource, caption_script: 'latin' },
    { ...okSource, layout: 'stretch' },
    { ...okSource, caption_style: 'neon' },
    { ...okSource, project: '..' },
    { ...okSource, project: '.' },
    { ...okSource, project: 'a/b' },
    { ...okSource, project: 'a;b' },
    { ...okSource, project: 'x'.repeat(81) },
    { ...okSource, brand: 'x'.repeat(101) },
    { ...okSource, brand: 'a\nb' },
    { ...okSource, brand: { a: 1 } },
    { ...okSource, brand_rules: 'r'.repeat(4001) },
    { ...okSource, brand_rules: 42 },
  ];
  for (const b of bad) {
    const r = await J(b);
    assert.equal(r.code, 400, JSON.stringify(b).slice(0, 120) + ' => ' + r.code);
    assert.equal(typeof r.body.error, 'string');
  }
  assert.equal(db.clip_jobs.length, 0);
  assert.equal(db.calls.length, 0, 'validation fail hone par Supabase call nahi honi chahiye');
});

test('create: boundary values accepted', async () => {
  makeDb();
  assert.equal((await J({ ...okSource, num_shorts: 1 })).code, 200);
  assert.equal((await J({ ...okSource, num_shorts: 50 })).code, 200);
  assert.equal((await J({ ...okSource, brand_rules: 'r'.repeat(4000) })).code, 200);
  assert.equal((await J({ ...okSource, brand: 'b'.repeat(100) })).code, 200);
  assert.equal((await J({ ...okSource, source_path: 'a/' + 'x'.repeat(495) })).code, 200);
  assert.equal((await J({ ...okSource, source_path: 'My Videos/Ep 1 (final).mp4' })).code, 200);
  assert.equal((await J({ ...okSource, source_path: 'ShortsTool/inbox/ep..1.mp4' })).code, 200); // '..' segment nahi, naam ke andar dots
});

test('list: newest first, default/clamped limit, status filter', async () => {
  const db = makeDb();
  for (let i = 0; i < 5; i++) await J({ ...okSource, source_path: `v${i}.mp4` });
  db.clip_jobs[0].status = 'done';
  const all = await J({ action: 'list' });
  assert.equal(all.body.jobs.length, 5);
  assert.deepEqual(all.body.jobs.map(j => j.source_path), ['v4.mp4', 'v3.mp4', 'v2.mp4', 'v1.mp4', 'v0.mp4']);
  assert.match(db.calls.at(-1).url, /limit=50/);
  assert.match(db.calls.at(-1).url, /order=created_at\.desc/);
  assert.equal((await J({ action: 'list', limit: 2 })).body.jobs.length, 2);
  assert.equal((await J({ action: 'list', status: 'done' })).body.jobs.length, 1);
  assert.equal((await J({ action: 'list', status: 'queued' })).body.jobs.length, 4);
  assert.equal((await J({ action: 'list', status: '' })).body.jobs.length, 5);
});

test('list: limit out of range is rejected (not silently passed to the query)', async () => {
  const db = makeDb();
  for (const limit of [0, -5, 101, 1e9, 2.5, 'abc', '5&select=*', '5;', {}, [3], true]) {
    db.calls.length = 0;
    const r = await J({ action: 'list', limit });
    assert.equal(r.code, 400, `limit=${JSON.stringify(limit)}`);
    assert.equal(db.calls.length, 0);
  }
  assert.equal((await J({ action: 'list', limit: '100' })).code, 200);
  assert.equal((await J({ action: 'list', limit: 1 })).code, 200);
});

test('injection: status / id parameters', async () => {
  const db = makeDb();
  const evil = ['queued&select=*', 'eq.x&select=*', 'queued,done', 'in.(queued)', 'queued)&or=(id.neq.0', 'DONE', 'x'];
  for (const status of evil) {
    db.calls.length = 0;
    const r = await J({ action: 'list', status });
    assert.equal(r.code, 400, status);
    assert.equal(db.calls.length, 0);
  }
  const ids = ['eq.x&select=*', '1 or 1=1', '*', '00000000-0000-4000-8000-000000000001&status=eq.failed',
    '00000000-0000-4000-8000-00000000000g', '', null, 7, { $ne: 1 }, ['a']];
  for (const action of ['get', 'retry', 'cancel']) {
    for (const id of ids) {
      db.calls.length = 0;
      const r = await J({ action, id });
      assert.equal(r.code, 400, `${action} ${JSON.stringify(id)}`);
      assert.equal(db.calls.length, 0);
    }
  }
});

test('get: found / not found / uppercase uuid normalised', async () => {
  const db = makeDb();
  const { body: { job } } = await J(okSource);
  assert.equal((await J({ action: 'get', id: job.id })).body.job.id, job.id);
  assert.equal((await J({ action: 'get', id: job.id.toUpperCase() })).body.job.id, job.id);
  assert.equal((await J({ action: 'get', id: '99999999-9999-4999-8999-999999999999' })).code, 404);
  assert.match(db.calls.at(-1).url, /limit=1/);
});

test('retry: only failed jobs; resets fields', async () => {
  const db = makeDb();
  const { body: { job } } = await J(okSource);
  const r0 = await J({ action: 'retry', id: job.id });
  assert.equal(r0.code, 409); // queued job retry nahi hoti
  Object.assign(db.clip_jobs[0], { status: 'failed', attempts: 3, error: 'boom', worker_id: 'w1', locked_at: 'x', progress: 'p' });
  const r1 = await J({ action: 'retry', id: job.id });
  assert.equal(r1.code, 200);
  assert.equal(r1.body.job.status, 'queued');
  assert.equal(r1.body.job.attempts, 0);
  assert.equal(r1.body.job.error, null);
  assert.equal(r1.body.job.worker_id, null);
  assert.equal(r1.body.job.locked_at, null);
  const patch = db.calls.filter(c => c.method === 'PATCH').at(-1);
  assert.match(patch.url, /status=eq\.failed/); // conditional update (race se bachav)
  for (const s of ['processing', 'done']) {
    db.clip_jobs[0].status = s;
    assert.equal((await J({ action: 'retry', id: job.id })).code, 409, s);
  }
  assert.equal((await J({ action: 'retry', id: '99999999-9999-4999-8999-999999999999' })).code, 404);
});

test('cancel: only queued jobs', async () => {
  const db = makeDb();
  const { body: { job } } = await J(okSource);
  const r = await J({ action: 'cancel', id: job.id });
  assert.equal(r.code, 200);
  assert.equal(r.body.job.status, 'failed');
  assert.equal(r.body.job.error, 'cancelled');
  assert.match(db.calls.filter(c => c.method === 'PATCH').at(-1).url, /status=eq\.queued/);
  for (const s of ['processing', 'done', 'failed']) {
    db.clip_jobs[0].status = s;
    assert.equal((await J({ action: 'cancel', id: job.id })).code, 409, s);
  }
  assert.equal((await J({ action: 'cancel', id: '99999999-9999-4999-8999-999999999999' })).code, 404);
});

test('worker: online/offline boundary (2 minutes) + counts', async () => {
  const db = makeDb();
  const realNow = Date.now;
  const T = Date.parse('2026-12-22T10:00:00Z');
  Date.now = () => T;
  try {
    const iso = ms => new Date(T - ms).toISOString();
    let r = await J({ action: 'worker' });
    assert.deepEqual([r.code, r.body.online, r.body.workers.length, r.body.queued, r.body.processing], [200, false, 0, 0, 0]);

    db.worker_heartbeat.push({ worker_id: 'w1', last_seen: iso(119_999), info: { job: 'x' } });
    assert.equal((await J({ action: 'worker' })).body.online, true);
    db.worker_heartbeat[0].last_seen = iso(120_000);
    assert.equal((await J({ action: 'worker' })).body.online, false, 'exactly 2 min = offline');
    db.worker_heartbeat[0].last_seen = iso(121_000);
    assert.equal((await J({ action: 'worker' })).body.online, false);
    db.worker_heartbeat.push({ worker_id: 'w2', last_seen: iso(5_000), info: null });
    r = await J({ action: 'worker' });
    assert.equal(r.body.online, true, 'ek bhi worker online ho to online');
    assert.deepEqual(r.body.workers.map(w => w.worker_id).sort(), ['w1', 'w2']);

    db.clip_jobs.push(
      { id: uid(), status: 'queued' }, { id: uid(), status: 'queued' }, { id: uid(), status: 'processing' },
      { id: uid(), status: 'done' }, { id: uid(), status: 'failed' });
    r = await J({ action: 'worker' });
    assert.equal(r.body.queued, 2);
    assert.equal(r.body.processing, 1);
  } finally { Date.now = realNow; }
});

test('errors: Supabase failure does not leak internals', async () => {
  makeDb();
  globalThis.fetch = async () => new Response('{"message":"password authentication failed for user postgres at 10.0.0.5","key":"service-key-for-tests"}', { status: 500 });
  const origErr = console.error; console.error = () => {};
  try {
    for (const b of [{ action: 'list' }, { action: 'worker' }, okSource]) {
      const r = await J(b);
      assert.equal(r.code, 500);
      assert.equal(r.body.error, 'Server error, dobara try karein');
      assert.ok(!JSON.stringify(r.body).includes('postgres'));
      assert.ok(!JSON.stringify(r.body).includes('service-key'));
    }
    const rb = await B({ action: 'list' });
    assert.equal(rb.code, 500);
    assert.ok(!JSON.stringify(rb.body).includes('postgres'));
  } finally { console.error = origErr; }
});

// ---------------- brands ----------------

test('brands: list sorted by name', async () => {
  const db = makeDb();
  db.brands.push({ id: uid(), name: 'Zed', rules: '' }, { id: uid(), name: 'Asort', rules: 'r' });
  const r = await B({ action: 'list' });
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.brands.map(x => x.name), ['Asort', 'Zed']);
  assert.match(db.calls.at(-1).url, /order=name\.asc/);
});

test('brands: upsert creates then updates by name (on_conflict=name)', async () => {
  const db = makeDb();
  const a = await B({ action: 'upsert', name: '  Asort  ', rules: 'rule 1' });
  assert.equal(a.code, 200);
  assert.equal(a.body.brand.name, 'Asort');
  const b = await B({ action: 'upsert', name: 'Asort', rules: 'rule 2' });
  assert.equal(b.body.brand.rules, 'rule 2');
  assert.equal(db.brands.length, 1);
  const post = db.calls.filter(c => c.method === 'POST').at(-1);
  assert.match(post.url, /on_conflict=name/);
  assert.match(post.headers.Prefer, /resolution=merge-duplicates/);
  const c = await B({ action: 'upsert', name: 'NoRules' });
  assert.equal(c.body.brand.rules, '');
  assert.equal((await B({ action: 'upsert', name: 'R4000', rules: 'r'.repeat(4000) })).code, 200);
  assert.equal((await B({ action: 'upsert', name: 'n'.repeat(100) })).code, 200);
});

test('brands: upsert/delete validation', async () => {
  const db = makeDb();
  const bad = [
    { action: 'upsert' }, { action: 'upsert', name: '' }, { action: 'upsert', name: '   ' }, { action: 'upsert', name: 5 },
    { action: 'upsert', name: 'n'.repeat(101) }, { action: 'upsert', name: 'a\nb' },
    { action: 'upsert', name: 'ok', rules: 'r'.repeat(4001) }, { action: 'upsert', name: 'ok', rules: { a: 1 } },
    { action: 'delete' }, { action: 'delete', id: 'eq.1&select=*' }, { action: 'delete', id: 5 }, { action: 'delete', id: '*' },
    { action: 'nope' },
  ];
  for (const b of bad) assert.equal((await B(b)).code, 400, JSON.stringify(b));
  assert.equal(db.calls.length, 0);
});

test('brands: delete by id, 404 when missing', async () => {
  const db = makeDb();
  const { body: { brand } } = await B({ action: 'upsert', name: 'Gone' });
  const r = await B({ action: 'delete', id: brand.id });
  assert.equal(r.code, 200);
  assert.deepEqual(r.body, { ok: true });
  assert.equal(db.brands.length, 0);
  assert.equal((await B({ action: 'delete', id: brand.id })).code, 404);
});
