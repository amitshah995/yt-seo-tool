// POST /api/channels  {action:'list'|'remove'|'update', ...}  (header x-app-password)
// refresh_token_enc kabhi response mein nahi jaata: explicit select.
import { sb, guard, fail } from './_lib/common.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANNEL_COLS = 'id,brand_id,yt_channel_id,title,status,created_at,updated_at,brands(name)';

export default async function handler(req, res) {
  if (!guard(req, res)) return;
  const b = req.body || {};
  try {
    if (b.action === 'list') {
      const rows = await sb(`channels?select=${encodeURIComponent(CHANNEL_COLS)}&order=created_at.asc`);
      const channels = (rows || []).map(({ brands, ...c }) => ({ ...c, brand_name: brands?.name || null }));
      const d = await sb('drive_connection?id=eq.1&select=email,updated_at');
      return res.json({ channels, drive: d && d[0] ? { connected: true, email: d[0].email, updated_at: d[0].updated_at } : { connected: false } });
    }
    if (b.action === 'remove') {
      if (!UUID.test(b.id || '')) return fail(res, 'id galat hai', 400);
      await sb(`channels?id=eq.${b.id}`, { method: 'DELETE' }); // pending post_queue rows cascade se hat jaati hain
      return res.json({ ok: true });
    }
    if (b.action === 'update') {
      if (!UUID.test(b.id || '')) return fail(res, 'id galat hai', 400);
      if (b.brand_id !== null && !UUID.test(b.brand_id || '')) return fail(res, 'brand_id galat hai (uuid ya null)', 400);
      const r = await sb(`channels?id=eq.${b.id}`, {
        method: 'PATCH', headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ brand_id: b.brand_id, updated_at: new Date().toISOString() }),
      });
      if (!r || !r.length) return fail(res, 'Channel nahi mila', 404);
      return res.json({ ok: true });
    }
    return fail(res, 'bad action', 400);
  } catch (e) { return fail(res, e); }
}
