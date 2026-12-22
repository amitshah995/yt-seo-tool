// Google OAuth + Drive (My Drive path download) + YouTube resumable upload. Plain fetch, no dependencies.
// Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, OAUTH_REDIRECT_URI (+ optional YT_CATEGORY_ID, YT_UPLOAD_CHUNK)
// Koi token log ya error message mein nahi jaata.

export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const YT = 'https://www.googleapis.com/youtube/v3';
const YT_UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';

export const SCOPES = {
  youtube: ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'],
  drive: ['https://www.googleapis.com/auth/drive.readonly'],
};

// code: invalid_grant | quota | upload_limit | forbidden | auth | bad_request | not_found | bad_path |
//       retryable | deadline | config | token_exchange | token_error | no_channel | upload_session
// permanent=true => dobara try karne ka fayda nahi.
export class GoogleError extends Error {
  constructor(message, { code = 'google_error', status = 0, permanent = false } = {}) {
    super(message);
    this.name = 'GoogleError';
    this.code = code; this.status = status; this.permanent = permanent;
  }
}

const realSleep = ms => new Promise(r => setTimeout(r, ms));
// RETRY_BASE_MS (optional env) retry delay ka base ms; default 1000.
const backoff = (i, cap = 30000) => {
  const base = process.env.RETRY_BASE_MS !== undefined ? Number(process.env.RETRY_BASE_MS) || 0 : 1000;
  return Math.min(cap, base * 2 ** i);
};
const readJson = async res => { try { return await res.json(); } catch { return null; } };
const apiMessage = (j, fb) => j?.error?.message || j?.error_description || (typeof j?.error === 'string' ? j.error : '') || fb;
const apiReason = j => j?.error?.errors?.[0]?.reason || j?.error?.status || '';

function classify(status, json, what) {
  const reason = apiReason(json);
  const msg = `${what}: ${apiMessage(json, 'HTTP ' + status)}`.slice(0, 300);
  if (status === 429 || status >= 500) return new GoogleError(msg, { code: 'retryable', status });
  if (status === 401) return new GoogleError(msg, { code: 'auth', status, permanent: true });
  if (status === 403) {
    if (/quotaExceeded|dailyLimitExceeded/i.test(reason)) return new GoogleError(msg, { code: 'quota', status });
    if (/rateLimitExceeded|userRateLimitExceeded/i.test(reason)) return new GoogleError(msg, { code: 'retryable', status });
    if (/uploadLimitExceeded/i.test(reason)) return new GoogleError(msg, { code: 'upload_limit', status, permanent: true });
    return new GoogleError(msg, { code: 'forbidden', status, permanent: true });
  }
  if (status === 404) return new GoogleError(msg, { code: 'not_found', status, permanent: true });
  return new GoogleError(msg, { code: 'bad_request', status, permanent: true });
}

export function oauthEnv() {
  const { GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret, OAUTH_REDIRECT_URI: redirect } = process.env;
  if (!id || !secret || !redirect) throw new GoogleError('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / OAUTH_REDIRECT_URI set nahi hain', { code: 'config', permanent: true });
  return { id, secret, redirect };
}

export function redirect(res, url) {
  res.statusCode = 302;
  res.setHeader('Location', url);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.end();
}

export function queryOf(req) {
  if (req.query && typeof req.query === 'object') return req.query;
  return Object.fromEntries(new URL(req.url || '/', 'http://x').searchParams);
}

// ---------- OAuth tokens ----------
async function tokenCall(params, { sleep = realSleep, tries = 3 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params),
      });
      const j = await readJson(res);
      if (res.ok) return j;
      if (j?.error === 'invalid_grant') {
        throw new GoogleError('Google token expire/revoke ho gaya', { code: 'invalid_grant', status: res.status, permanent: true });
      }
      if (res.status === 429 || res.status >= 500) { last = classify(res.status, j, 'Google token'); }
      else throw new GoogleError(`Google token: ${apiMessage(j, 'HTTP ' + res.status)}`.slice(0, 300), { code: 'token_error', status: res.status, permanent: true });
    } catch (e) {
      if (e instanceof GoogleError && (e.permanent || e.code === 'invalid_grant')) throw e;
      last = e instanceof GoogleError ? e : new GoogleError('Google token: network error', { code: 'retryable' });
    }
    if (i < tries - 1) await sleep(backoff(i));
  }
  throw last;
}

export async function refreshAccessToken(refreshToken, opts) {
  const { id, secret } = oauthEnv();
  const j = await tokenCall({ client_id: id, client_secret: secret, refresh_token: refreshToken, grant_type: 'refresh_token' }, opts);
  if (!j?.access_token) throw new GoogleError('Google ne access token nahi diya', { code: 'token_error' });
  return j.access_token;
}

export async function exchangeCode(code, opts) {
  const { id, secret, redirect: uri } = oauthEnv();
  try {
    return await tokenCall({ code, client_id: id, client_secret: secret, redirect_uri: uri, grant_type: 'authorization_code' }, opts);
  } catch (e) {
    if (e instanceof GoogleError && e.code !== 'config') throw new GoogleError('Code exchange fail hua', { code: 'token_exchange', status: e.status, permanent: true });
    throw e;
  }
}

async function getJson(url, accessToken, what, { sleep = realSleep, tries = 3 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { Authorization: 'Bearer ' + accessToken } });
      const j = await readJson(res);
      if (res.ok) return j;
      last = classify(res.status, j, what);
      if (last.permanent || last.code === 'quota') throw last;
    } catch (e) {
      if (e instanceof GoogleError && (e.permanent || e.code === 'quota')) throw e;
      last = e instanceof GoogleError ? e : new GoogleError(`${what}: network error`, { code: 'retryable' });
    }
    if (i < tries - 1) await sleep(backoff(i));
  }
  throw last;
}

export async function getMyChannel(accessToken, opts) {
  const j = await getJson(`${YT}/channels?part=snippet&mine=true`, accessToken, 'YouTube channel', opts);
  const c = j?.items?.[0];
  if (!c) throw new GoogleError('Is Google account par YouTube channel nahi mila', { code: 'no_channel', permanent: true });
  return { id: c.id, title: c.snippet?.title || '' };
}

export async function getDriveEmail(accessToken, opts) {
  try {
    const j = await getJson(`${DRIVE}/about?fields=${encodeURIComponent('user(emailAddress)')}`, accessToken, 'Drive about', { ...opts, tries: 1 });
    return j?.user?.emailAddress || null;
  } catch { return null; }
}

// ---------- Drive: My Drive ke andar path se file ----------
export const escapeDriveName = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

async function driveList(accessToken, q, fields, opts) {
  const url = `${DRIVE}/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(fields)}&pageSize=10&orderBy=createdTime&spaces=drive`;
  const j = await getJson(url, accessToken, 'Drive list', opts);
  return j?.files || [];
}

export async function resolveDrivePath(accessToken, path, opts) {
  const parts = String(path || '').split('/').map(s => s.trim()).filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..')) {
    throw new GoogleError('Drive path galat hai', { code: 'bad_path', permanent: true });
  }
  const FOLDER = 'application/vnd.google-apps.folder';
  let parent = 'root';
  for (let i = 0; i < parts.length - 1; i++) {
    const q = `name = '${escapeDriveName(parts[i])}' and '${parent}' in parents and mimeType = '${FOLDER}' and trashed = false`;
    const f = await driveList(accessToken, q, 'files(id,name)', opts);
    if (!f.length) throw new GoogleError(`Drive mein folder nahi mila: ${parts.slice(0, i + 1).join('/')}`, { code: 'not_found', permanent: true });
    parent = f[0].id;
  }
  const name = parts[parts.length - 1];
  const q = `name = '${escapeDriveName(name)}' and '${parent}' in parents and mimeType != '${FOLDER}' and trashed = false`;
  const f = await driveList(accessToken, q, 'files(id,name,size)', opts);
  if (!f.length) throw new GoogleError(`Drive mein file nahi mili: ${parts.join('/')}`, { code: 'not_found', permanent: true });
  const size = Number(f[0].size);
  if (!Number.isFinite(size) || size <= 0) throw new GoogleError('Drive file khali hai ya size nahi mila', { code: 'bad_request', permanent: true });
  return { id: f[0].id, size, name: f[0].name };
}

// Drive se sirf [start, end] bytes (end inclusive) padho: memory ek chunk jitni.
export async function driveReadRange(accessToken, fileId, start, end, { sleep = realSleep, tries = 3 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`${DRIVE}/files/${encodeURIComponent(fileId)}?alt=media`, {
        headers: { Authorization: 'Bearer ' + accessToken, Range: `bytes=${start}-${end}` },
      });
      if (res.status === 206 || res.status === 200) {
        let buf = Buffer.from(await res.arrayBuffer());
        if (res.status === 200 && buf.length > end - start + 1) buf = buf.subarray(start, end + 1); // server ne Range ignore kiya
        if (buf.length === end - start + 1) return buf;
        last = new GoogleError('Drive se poora chunk nahi aaya', { code: 'retryable' });
      } else {
        last = classify(res.status, await readJson(res), 'Drive download');
        if (last.permanent || last.code === 'quota') throw last;
      }
    } catch (e) {
      if (e instanceof GoogleError && (e.permanent || e.code === 'quota')) throw e;
      last = e instanceof GoogleError ? e : new GoogleError('Drive download: network error', { code: 'retryable' });
    }
    if (i < tries - 1) await sleep(backoff(i));
  }
  throw last;
}

// ---------- YouTube metadata cleanup ----------
const clean = s => String(s ?? '').replace(/[<>]/g, '').replace(/\r\n?/g, '\n');
export const limitChars = (s, n) => { const a = Array.from(s); return a.length <= n ? s : a.slice(0, n).join('').trimEnd(); };
export function limitBytes(s, n) {
  let out = '', b = 0;
  for (const ch of s) { const l = Buffer.byteLength(ch); if (b + l > n) break; out += ch; b += l; }
  return out === s ? s : out.trimEnd();
}
export function buildTags(tags) {
  const out = []; const seen = new Set(); let total = 0;
  for (let t of Array.isArray(tags) ? tags : []) {
    if (typeof t !== 'string') continue;
    t = clean(t).replace(/\s+/g, ' ').replace(/^#/, '').trim();
    if (!t || t.length > 100 || seen.has(t.toLowerCase())) continue;
    const cost = t.length + (t.includes(' ') ? 2 : 0) + (out.length ? 1 : 0);
    if (total + cost > 500) break;
    seen.add(t.toLowerCase()); out.push(t); total += cost;
  }
  return out;
}

// YouTube: title <=100 chars, description <=5000 BYTES, tags total <=500 chars, '<' '>' allowed nahi.
// publishAt sirf private video ke saath chalta hai.
export function buildVideoResource({ title, description, tags, privacy = 'private', publishAt, categoryId }) {
  const t = limitChars(clean(title).replace(/\s+/g, ' ').trim(), 100);
  if (!t) throw new GoogleError('Title khali hai', { code: 'bad_request', permanent: true });
  const status = { privacyStatus: publishAt ? 'private' : privacy, selfDeclaredMadeForKids: false };
  if (publishAt) status.publishAt = new Date(publishAt).toISOString();
  return {
    snippet: {
      title: t,
      description: limitBytes(clean(description).trim(), 5000),
      tags: buildTags(tags),
      categoryId: String(categoryId || process.env.YT_CATEGORY_ID || '22'),
    },
    status,
  };
}

// ---------- YouTube resumable upload (Drive se chunk by chunk) ----------
function chunkSize() {
  const n = Number(process.env.YT_UPLOAD_CHUNK) || 8 * 1024 * 1024;
  return Math.max(262144, Math.floor(n / 262144) * 262144); // 256 KiB ka multiple zaroori
}
const rangeEnd = res => {
  const m = /bytes=0-(\d+)/.exec(res.headers.get('range') || '');
  return m ? Number(m[1]) + 1 : 0; // next offset
};

// Resume: "bytes */size" se pucho kitna pahunch chuka hai. Returns {done, id} ya {offset}.
async function queryProgress(session, size) {
  const res = await fetch(session, { method: 'PUT', redirect: 'manual', headers: { 'Content-Range': `bytes */${size}` } });
  if (res.status === 308) return { offset: rangeEnd(res) };
  if (res.status === 200 || res.status === 201) return { done: true, id: (await readJson(res))?.id };
  if (res.status === 404 || res.status === 410) throw new GoogleError('Upload session expire ho gayi', { code: 'upload_session' });
  throw classify(res.status, await readJson(res), 'YouTube upload status');
}

// accessToken = YouTube token (upload), driveToken = Drive token (file padhne ke liye). Dono alag Google tokens hain.
export async function uploadVideo({ accessToken, driveToken, fileId, size, resource, sleep = realSleep, deadline = Infinity, maxStrikes = 5 }) {
  if (!driveToken) throw new GoogleError('driveToken missing (code bug)', { code: 'bad_request', permanent: true });
  const part = 'snippet,status';
  const initRes = await fetch(`${YT_UPLOAD}?uploadType=resumable&part=${part}`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(size),
      'X-Upload-Content-Type': 'video/mp4',
    },
    body: JSON.stringify(resource),
  });
  if (!initRes.ok) throw classify(initRes.status, await readJson(initRes), 'YouTube upload start');
  const session = initRes.headers.get('location');
  if (!session) throw new GoogleError('YouTube ne upload session URL nahi diya', { code: 'upload_session' });

  const CHUNK = chunkSize();
  let offset = 0, strikes = 0;
  while (true) {
    if (Date.now() > deadline) throw new GoogleError('Time budget khatam: upload adhoora chhoda', { code: 'deadline' });
    const end = Math.min(offset + CHUNK, size) - 1;
    const data = await driveReadRange(driveToken, fileId, offset, end, { sleep });
    let res = null, err = null;
    try {
      res = await fetch(session, {
        method: 'PUT',
        redirect: 'manual', // 308 "Resume Incomplete" ko redirect na samjho
        headers: { 'Content-Range': `bytes ${offset}-${end}/${size}`, 'Content-Type': 'video/mp4' },
        body: data,
      });
    } catch { err = new GoogleError('YouTube upload: network error', { code: 'retryable' }); }

    if (res && (res.status === 200 || res.status === 201)) {
      const id = (await readJson(res))?.id;
      if (!id) throw new GoogleError('YouTube ne video id nahi diya', { code: 'retryable' });
      return id;
    }
    if (res && res.status === 308) { offset = rangeEnd(res); strikes = 0; continue; }
    if (res && !(res.status === 429 || res.status >= 500)) {
      throw classify(res.status, await readJson(res), 'YouTube upload'); // permanent / quota
    }
    // 5xx / 429 / network: backoff, phir server se poocho kitna mila
    err = err || classify(res.status, await readJson(res), 'YouTube upload');
    if (++strikes > maxStrikes) throw err;
    await sleep(backoff(strikes - 1));
    try {
      const p = await queryProgress(session, size);
      if (p.done) { if (p.id) return p.id; throw new GoogleError('YouTube ne video id nahi diya', { code: 'retryable' }); }
      offset = p.offset;
    } catch (e) {
      if (e instanceof GoogleError && e.code === 'upload_session') throw e;
      // status query bhi fail: wahi offset se dobara bhejo
    }
  }
}
