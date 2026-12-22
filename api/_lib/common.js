// Shared helpers for all /api/*.js functions (Vercel ignores files starting with "_").
// Env: SUPABASE_URL, SUPABASE_SERVICE_KEY, APP_PASSWORD
const U = process.env.SUPABASE_URL, K = process.env.SUPABASE_SERVICE_KEY;

// Supabase REST (PostgREST) call with the service key. path example: 'clip_jobs?status=eq.queued&select=*'
export const sb = (path, opt = {}) =>
  fetch(`${U}/rest/v1/${path}`, {
    ...opt,
    headers: { apikey: K, Authorization: 'Bearer ' + K, 'Content-Type': 'application/json', ...(opt.headers || {}) },
  }).then(async r => {
    const t = await r.text();
    if (!r.ok) throw new Error(t);
    return t ? JSON.parse(t) : null;
  });

// Call a Postgres function: await rpc('claim_next_post', { p_stale_minutes: 30 })
export const rpc = (fn, args = {}) => sb(`rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });

// Same auth as api/db.js and api/generate.js: header x-app-password must equal APP_PASSWORD.
// Returns true if OK. Otherwise sends 401/405 and returns false (caller must `return`).
export function guard(req, res, { method = 'POST' } = {}) {
  if (req.method !== method) { res.status(405).json({ error: method + ' only' }); return false; }
  if (!process.env.APP_PASSWORD || req.headers['x-app-password'] !== process.env.APP_PASSWORD) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

export const fail = (res, e, code = 500) => res.status(code).json({ error: String(e && e.message || e) });
