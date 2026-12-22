// Test helpers: env, fake Supabase (PostgREST subset), fake Google (OAuth, Drive, YouTube resumable), req/res mocks.
// IMPORTANT: ye file sabse pehle import ho (env api modules ke load se pehle set hona chahiye).
import crypto from 'node:crypto';

export const KEY_B64 = Buffer.alloc(32, 7).toString('base64');
Object.assign(process.env, {
  SUPABASE_URL: 'https://sb.test', SUPABASE_SERVICE_KEY: 'svc-key', APP_PASSWORD: 'pw',
  TOKEN_ENC_KEY: KEY_B64, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret',
  OAUTH_REDIRECT_URI: 'https://app.test/api/oauth-callback', RETRY_BASE_MS: '1', YT_UPLOAD_CHUNK: '262144',
});

export const uuid = () => crypto.randomUUID();
export const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- req/res ----------
export function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined, ended: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; this.ended = true; return this; },
    end() { this.ended = true; },
  };
}
export async function call(handler, { method = 'POST', body, query, password = 'pw' } = {}) {
  const res = mkRes();
  await handler({ method, body, query, headers: { 'x-app-password': password }, url: '/' }, res);
  return res;
}

// ---------- fake Supabase ----------
const FK = { channels: { brands: 'brand_id' }, post_queue: { channels: 'channel_id' } };
const UNIQUE = { post_queue: ['job_id', 'clip_name', 'channel_id'], channels: ['yt_channel_id'], brands: ['name'] };

function splitTop(s) {
  const out = []; let d = 0, cur = '';
  for (const ch of s) {
    if (ch === '(') d++; if (ch === ')') d--;
    if (ch === ',' && d === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

export class FakeDB {
  constructor() {
    this.t = { clip_jobs: [], channels: [], brands: [], drive_connection: [], post_queue: [] };
    this.calls = [];
  }
  insertRow(table, row) {
    const defaults = table === 'post_queue'
      ? { status: 'queued', attempts: 0, privacy: 'private', tags: [], description: '', publish_at: null, yt_video_id: null, error: null, locked_at: null }
      : table === 'channels' ? { status: 'connected', brand_id: null } : {};
    return { id: uuid(), created_at: new Date().toISOString(), ...defaults, ...row };
  }
  filter(table, params) {
    let rows = this.t[table];
    for (const [k, v] of params) {
      if (['select', 'order', 'limit', 'on_conflict'].includes(k)) continue;
      const m = /^(eq|in|neq)\.(.*)$/.exec(v);
      if (!m) continue;
      if (m[1] === 'eq') rows = rows.filter(r => String(r[k]) === m[2]);
      else if (m[1] === 'neq') rows = rows.filter(r => String(r[k]) !== m[2]);
      else { const set = m[2].replace(/^\(|\)$/g, '').split(','); rows = rows.filter(r => set.includes(String(r[k]))); }
    }
    return rows;
  }
  project(table, rows, select) {
    if (!select || select === '*') return rows.map(r => ({ ...r }));
    return rows.map(r => {
      const o = {};
      for (const part of splitTop(select)) {
        const m = /^(\w+)\((.*)\)$/.exec(part);
        if (m) {
          const fk = FK[table]?.[m[1]];
          const target = this.t[m[1]].find(x => x.id === r[fk]);
          o[m[1]] = target ? this.project(m[1], [target], m[2])[0] : null;
        } else if (part === '*') Object.assign(o, r);
        else o[part] = r[part];
      }
      return o;
    });
  }
  claimNextPost({ p_stale_minutes = 30, p_max_attempts = 3 } = {}) {
    const stale = Date.now() - p_stale_minutes * 60000;
    for (const r of this.t.post_queue) {
      if (r.status === 'uploading' && new Date(r.locked_at).getTime() < stale) {
        if (r.attempts >= p_max_attempts) r.status = 'failed'; else r.status = 'queued';
      }
    }
    const q = this.t.post_queue.filter(r => r.status === 'queued')
      .sort((a, b) => new Date(a.publish_at || a.created_at) - new Date(b.publish_at || b.created_at) || a.seq - b.seq);
    const r = q[0];
    if (!r) return [];
    Object.assign(r, { status: 'uploading', locked_at: new Date().toISOString(), attempts: r.attempts + 1, error: null });
    return [{ ...r }];
  }
  handle(method, url, bodyText, headers) {
    const u = new URL(url);
    const path = u.pathname.replace('/rest/v1/', '');
    this.calls.push({ method, path, search: u.search, body: bodyText });
    if (headers.apikey !== 'svc-key' || headers.authorization !== 'Bearer svc-key') return [401, { message: 'bad key' }];
    if (path.startsWith('rpc/')) {
      if (path === 'rpc/claim_next_post') return [200, this.claimNextPost(JSON.parse(bodyText || '{}'))];
      return [404, { message: 'no rpc' }];
    }
    const table = path;
    if (!this.t[table]) return [404, { message: 'no table ' + table }];
    const prefer = headers.prefer || '';
    const wantRep = /return=representation/.test(prefer);
    const select = u.searchParams.get('select');
    if (method === 'GET') {
      let rows = this.filter(table, u.searchParams);
      const lim = u.searchParams.get('limit'); if (lim) rows = rows.slice(0, Number(lim));
      return [200, this.project(table, rows, select)];
    }
    if (method === 'POST') {
      const body = JSON.parse(bodyText);
      const arr = Array.isArray(body) ? body : [body];
      const conflict = u.searchParams.get('on_conflict');
      const out = [];
      if (conflict && /merge-duplicates/.test(prefer)) {
        for (const row of arr) {
          const ex = this.t[table].find(r => r[conflict] === row[conflict]);
          if (ex) { Object.assign(ex, row); out.push(ex); }
          else { const n = this.insertRow(table, row); n.seq = this.t[table].length; this.t[table].push(n); out.push(n); }
        }
      } else {
        const keys = UNIQUE[table] || [];
        const staged = [];
        for (const row of arr) {
          const n = this.insertRow(table, row);
          if (keys.length && [...this.t[table], ...staged].some(r => keys.every(k => r[k] === n[k]))) {
            return [409, { code: '23505', message: 'duplicate key value violates unique constraint' }];
          }
          staged.push(n);
        }
        staged.forEach((n, i) => { n.seq = this.t[table].length + i; });
        this.t[table].push(...staged); out.push(...staged);
      }
      return [201, wantRep ? this.project(table, out, select) : null];
    }
    if (method === 'PATCH') {
      const rows = this.filter(table, u.searchParams);
      const body = JSON.parse(bodyText);
      rows.forEach(r => Object.assign(r, body));
      return [200, wantRep ? this.project(table, rows, select) : null];
    }
    if (method === 'DELETE') {
      const rows = new Set(this.filter(table, u.searchParams));
      this.t[table] = this.t[table].filter(r => !rows.has(r));
      if (table === 'channels') this.t.post_queue = this.t.post_queue.filter(p => this.t.channels.some(c => c.id === p.channel_id));
      return [204, null];
    }
    return [405, { message: 'method' }];
  }
}

// ---------- fake Google ----------
export class FakeGoogle {
  constructor() {
    this.codes = {};          // code -> token response
    this.refresh = {};        // refresh_token -> access_token (ya 'invalid_grant')
    this.channelOf = {};      // access_token -> {id,title}
    this.emailOf = {};        // access_token -> email
    this.nodes = [];          // drive tree [{id,name,parent,folder,data}]
    this.queries = [];        // drive q strings (decoded)
    this.plan = [];           // YouTube chunk PUT plan: 'ok' | '503' | 'partial' | '400'
    this.sessions = {};
    this.inits = [];          // video resources posted to init
    this.delayMs = 0;
    this.tokenCalls = [];
    this.videoSeq = 0;
    this.driveOnly = new Set();  // access tokens that only carry Drive scopes
    this.ytOnly = new Set();     // access tokens that only carry YouTube scopes
  }
  addFile(pathStr, data) {
    const parts = pathStr.split('/'); let parent = 'root';
    parts.forEach((name, i) => {
      const last = i === parts.length - 1;
      let n = this.nodes.find(x => x.name === name && x.parent === parent && x.folder === !last);
      if (!n) { n = { id: 'id_' + this.nodes.length, name, parent, folder: !last, data: last ? data : null }; this.nodes.push(n); }
      parent = n.id;
    });
  }
  async handle(method, url, opts) {
    const u = new URL(url); const h = Object.fromEntries(Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (this.delayMs) await sleep(this.delayMs);
    const json = (s, o, hd = {}) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', ...hd } });
    if (u.host === 'oauth2.googleapis.com') {
      const p = new URLSearchParams(String(opts.body));
      this.tokenCalls.push(Object.fromEntries(p));
      if (p.get('grant_type') === 'authorization_code') {
        const t = this.codes[p.get('code')];
        return t ? json(200, t) : json(400, { error: 'invalid_grant' });
      }
      const at = this.refresh[p.get('refresh_token')];
      if (!at || at === 'invalid_grant') return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      return json(200, { access_token: at, expires_in: 3599 });
    }
    if (u.host === 'upload.test') return this.session(method, u, opts, h, json);
    const tok = (h.authorization || '').replace('Bearer ', '');
    const noScope = () => json(403, { error: { message: 'Request had insufficient authentication scopes.', errors: [{ reason: 'insufficientPermissions' }] } });
    if (u.pathname.startsWith('/drive/') && this.ytOnly.has(tok)) return noScope();
    if ((u.pathname.startsWith('/youtube/') || u.pathname.startsWith('/upload/youtube/')) && this.driveOnly.has(tok)) return noScope();
    if (u.pathname === '/youtube/v3/channels') {
      const c = this.channelOf[tok]; return json(200, { items: c ? [{ id: c.id, snippet: { title: c.title } }] : [] });
    }
    if (u.pathname === '/drive/v3/about') {
      return this.emailOf[tok] ? json(200, { user: { emailAddress: this.emailOf[tok] } }) : json(403, { error: { message: 'no' } });
    }
    if (u.pathname === '/drive/v3/files') {
      const q = u.searchParams.get('q'); this.queries.push(q);
      const m = /^name = '(.*)' and '([^']+)' in parents and mimeType (=|!=) '([^']+)' and trashed = false$/.exec(q);
      if (!m) return json(400, { error: { message: 'bad q' } });
      const name = m[1].replace(/\\(.)/g, '$1');
      const folder = m[3] === '=';
      const files = this.nodes.filter(n => n.name === name && n.parent === m[2] && n.folder === folder)
        .map(n => ({ id: n.id, name: n.name, ...(n.folder ? {} : { size: String(n.data.length) }) }));
      return json(200, { files });
    }
    const dm = /^\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
    if (dm && u.searchParams.get('alt') === 'media') {
      const n = this.nodes.find(x => x.id === decodeURIComponent(dm[1]));
      if (!n) return json(404, { error: { message: 'not found' } });
      const r = /bytes=(\d+)-(\d+)/.exec(h.range || '');
      if (!r) return new Response(n.data, { status: 200 });
      return new Response(n.data.subarray(Number(r[1]), Number(r[2]) + 1), { status: 206 });
    }
    if (u.pathname === '/upload/youtube/v3/videos' && method === 'POST') {
      if (h['x-upload-content-length'] === undefined) return json(400, { error: { message: 'no length' } });
      const id = 's' + (Object.keys(this.sessions).length + 1);
      this.sessions[id] = { size: Number(h['x-upload-content-length']), got: Buffer.alloc(0), resource: JSON.parse(opts.body), token: tok };
      this.inits.push(this.sessions[id].resource);
      return json(200, {}, { location: `https://upload.test/${id}` });
    }
    return json(404, { error: { message: 'unhandled ' + url } });
  }
  session(method, u, opts, h, json) {
    const s = this.sessions[u.pathname.slice(1)];
    const rng = () => (s.got.length ? { range: `bytes=0-${s.got.length - 1}` } : {});
    if (!s) return json(404, {});
    if (method !== 'PUT') return json(405, {});
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(h['content-range'] || '');
    if (!m) { // bytes */size
      if (s.got.length === s.size) return json(200, { id: s.videoId });
      return new Response(null, { status: 308, headers: rng() });
    }
    const act = this.plan.shift() || 'ok';
    const body = Buffer.from(opts.body);
    if (act === '503') return json(503, { error: { message: 'backend error' } });
    if (act === '400') return json(400, { error: { message: 'invalid metadata', errors: [{ reason: 'invalidTitle' }] } });
    if (act === 'quota') return json(403, { error: { message: 'quota', errors: [{ reason: 'quotaExceeded' }] } });
    if (Number(m[1]) !== s.got.length) return new Response(null, { status: 308, headers: rng() });
    if (act === 'partial') { s.got = Buffer.concat([s.got, body.subarray(0, 262144)]); return json(503, { error: { message: 'cut' } }); }
    s.got = Buffer.concat([s.got, body]);
    if (s.got.length === s.size) { s.videoId = 'vid' + (++this.videoSeq); return json(200, { id: s.videoId }); }
    return new Response(null, { status: 308, headers: rng() });
  }
}

export function install(db, google) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const headers = Object.fromEntries(Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (u.startsWith('https://sb.test/')) {
      const [status, body] = db.handle(opts.method || 'GET', u, opts.body, headers);
      return new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }
    return google.handle(opts.method || 'GET', u, opts);
  };
  return () => { globalThis.fetch = orig; };
}
