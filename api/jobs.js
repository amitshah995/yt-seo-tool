// Shorts jobs API. Contract: docs/CONTRACT.md. Env: SUPABASE_URL, SUPABASE_SERVICE_KEY, APP_PASSWORD
import { sb, guard } from './_lib/common.js';

const STATUSES = ['queued', 'processing', 'done', 'failed'];
const SCRIPTS = ['roman', 'native'];
const LAYOUTS = ['blurfit', 'crop'];
const CAPTION_STYLES = ['hormozi', 'pill', 'lime', 'oneword', 'clean', 'default'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ONLINE_MS = 2 * 60 * 1000;

class Bad extends Error { constructor(msg, code = 400) { super(msg); this.code = code; } }

const CONTROL = /[\u0000-\u001f\u007f]/;
const str = (v, name, { max, min = 0, def } = {}) => {
  if (v === undefined || v === null) {
    if (def !== undefined) return def;
    throw new Bad(`${name} chahiye`);
  }
  if (typeof v !== 'string') throw new Bad(`${name} text hona chahiye`);
  const s = v.trim();
  if (s.length < min) throw new Bad(`${name} chahiye`);
  if (s.length > max) throw new Bad(`${name} bahut lamba hai (max ${max})`);
  return s;
};
const oneOf = (v, list, name, def) => {
  if (v === undefined || v === null || v === '') return def;
  if (!list.includes(v)) throw new Bad(`${name} galat hai`);
  return v;
};
const intIn = (v, name, lo, hi, def) => {
  if (v === undefined || v === null || v === '') return def;
  const n = typeof v === 'string' && /^\d{1,6}$/.test(v.trim()) ? Number(v.trim()) : v;
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Bad(`${name} ${lo} se ${hi} ke beech poora number hona chahiye`);
  return n;
};
const uuid = (v, name = 'id') => {
  if (typeof v !== 'string' || !UUID.test(v)) throw new Bad(`${name} galat hai`);
  return v.toLowerCase();
};

const cleanProject = v => {
  const p = str(v, 'project', { max: 80, def: 'ShortsTool' });
  if (!/^[A-Za-z0-9 ._-]+$/.test(p) || /^\.+$/.test(p)) throw new Bad('project folder ke naam mein sirf letters, digits, space . _ - chalte hain');
  return p;
};
const cleanSourcePath = v => {
  const p = str(v, 'source_path', { max: 500, min: 1 });
  if (CONTROL.test(p) || p.includes('\\')) throw new Bad('source_path galat hai');
  if (p.startsWith('/')) throw new Bad('source_path / se shuru nahi ho sakta (My Drive ke andar ka path likhein)');
  const parts = p.split('/');
  if (parts.some(s => s === '' || s === '.' || s === '..')) throw new Bad('source_path galat hai');
  return p;
};

const q = encodeURIComponent;
const now = () => new Date().toISOString();

async function create(b) {
  const brand = str(b.brand, 'brand', { max: 100, def: '' });
  if (CONTROL.test(brand)) throw new Bad('brand galat hai');
  const row = {
    brand,
    project: cleanProject(b.project),
    source_path: cleanSourcePath(b.source_path),
    num_shorts: intIn(b.num_shorts, 'num_shorts', 1, 50, 5),
    language: 'hi',
    caption_script: oneOf(b.caption_script, SCRIPTS, 'caption_script', 'roman'),
    layout: oneOf(b.layout, LAYOUTS, 'layout', 'blurfit'),
    caption_style: oneOf(b.caption_style, CAPTION_STYLES, 'caption_style', 'hormozi'),
    brand_rules: str(b.brand_rules, 'brand_rules', { max: 4000, def: '' }),
  };
  if (b.language !== undefined && b.language !== null && b.language !== '') {
    const l = typeof b.language === 'string' ? b.language.trim().toLowerCase() : '';
    if (!/^[a-z]{2,3}$/.test(l)) throw new Bad('language 2-3 letters ka code hona chahiye (jaise hi, en)');
    row.language = l;
  }
  if (!row.brand_rules && row.brand) {
    const r = await sb(`brands?name=eq.${q(row.brand)}&select=rules&limit=1`);
    if (r && r[0] && r[0].rules) row.brand_rules = r[0].rules;
  }
  const out = await sb('clip_jobs', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(row) });
  return { job: out[0] };
}

async function list(b) {
  const limit = intIn(b.limit, 'limit', 1, 100, 50) ;
  let path = `clip_jobs?select=*&order=created_at.desc&limit=${limit}`;
  const status = oneOf(b.status, STATUSES, 'status', undefined);
  if (status) path += `&status=eq.${q(status)}`;
  return { jobs: await sb(path) };
}

async function get(b) {
  const id = uuid(b.id);
  const r = await sb(`clip_jobs?id=eq.${q(id)}&select=*&limit=1`);
  if (!r || !r[0]) throw new Bad('Job nahi mili', 404);
  return { job: r[0] };
}

// Conditional update: sirf tab jab status expected ho. Khali result = ya job nahi hai ya status galat.
async function transition(id, fromStatus, patch, wrongMsg) {
  const r = await sb(`clip_jobs?id=eq.${q(id)}&status=eq.${q(fromStatus)}`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ ...patch, updated_at: now() }),
  });
  if (r && r[0]) return { job: r[0] };
  const e = await sb(`clip_jobs?id=eq.${q(id)}&select=id&limit=1`);
  if (!e || !e[0]) throw new Bad('Job nahi mili', 404);
  throw new Bad(wrongMsg, 409);
}

const retry = b => transition(uuid(b.id), 'failed',
  { status: 'queued', attempts: 0, error: null, worker_id: null, locked_at: null, progress: '' },
  'Sirf failed job dobara try ho sakti hai');

const cancel = b => transition(uuid(b.id), 'queued',
  { status: 'failed', error: 'cancelled', progress: '' },
  'Sirf queued job cancel ho sakti hai');

async function worker() {
  const [hb, active] = await Promise.all([
    sb('worker_heartbeat?select=worker_id,last_seen,info&order=last_seen.desc&limit=20'),
    sb('clip_jobs?select=status&status=in.(queued,processing)&limit=1000'),
  ]);
  const t = Date.now();
  const workers = hb || [];
  const online = workers.some(w => t - new Date(w.last_seen).getTime() < ONLINE_MS);
  const rows = active || [];
  return {
    online, workers,
    queued: rows.filter(r => r.status === 'queued').length,
    processing: rows.filter(r => r.status === 'processing').length,
  };
}

const ACTIONS = { create, list, get, retry, cancel, worker };

export default async function handler(req, res) {
  if (!guard(req, res)) return;
  try {
    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { throw new Bad('JSON galat hai'); } }
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Bad('JSON body chahiye');
    const fn = Object.prototype.hasOwnProperty.call(ACTIONS, b.action) ? ACTIONS[b.action] : null;
    if (!fn) throw new Bad('action galat hai');
    return res.status(200).json(await fn(b));
  } catch (e) {
    if (e instanceof Bad) return res.status(e.code).json({ error: e.message });
    console.error('jobs api error:', e && e.message); // internals sirf server log mein
    return res.status(500).json({ error: 'Server error, dobara try karein' });
  }
}
