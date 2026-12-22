// Brands API (brand name + rules). Contract: docs/CONTRACT.md
import { sb, guard } from './_lib/common.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class Bad extends Error { constructor(msg, code = 400) { super(msg); this.code = code; } }

async function list() {
  return { brands: await sb('brands?select=*&order=name.asc') };
}

async function upsert(b) {
  if (typeof b.name !== 'string') throw new Bad('name chahiye');
  const name = b.name.trim();
  if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) throw new Bad('name 1 se 100 characters ka hona chahiye');
  const rules = b.rules === undefined || b.rules === null ? '' : b.rules;
  if (typeof rules !== 'string') throw new Bad('rules text hona chahiye');
  if (rules.length > 4000) throw new Bad('rules bahut lambe hain (max 4000)');
  const out = await sb('brands?on_conflict=name', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({ name, rules }),
  });
  return { brand: out[0] };
}

async function del(b) {
  if (typeof b.id !== 'string' || !UUID.test(b.id)) throw new Bad('id galat hai');
  const r = await sb(`brands?id=eq.${encodeURIComponent(b.id.toLowerCase())}`, { method: 'DELETE', headers: { Prefer: 'return=representation' } });
  if (!r || !r[0]) throw new Bad('Brand nahi mila', 404);
  return { ok: true };
}

const ACTIONS = { list, upsert, delete: del };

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
    console.error('brands api error:', e && e.message);
    return res.status(500).json({ error: 'Server error, dobara try karein' });
  }
}
