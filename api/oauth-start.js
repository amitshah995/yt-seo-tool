// GET /api/oauth-start?kind=youtube|drive&brand_id=<uuid>&p=<APP_PASSWORD>
// Google consent screen par redirect karta hai (offline access, refresh token ke liye).
// NOTE: `p` URL mein hai (browser redirect ke liye GET chahiye), isliye ye link share/save na karein.
import { AUTH_URL, SCOPES, oauthEnv, redirect, queryOf } from './_lib/google.js';
import { safeEqual, signState } from './_lib/crypto.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  const q = queryOf(req);
  if (!process.env.APP_PASSWORD || !safeEqual(q.p || '', process.env.APP_PASSWORD)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const kind = q.kind;
  if (kind !== 'youtube' && kind !== 'drive') return res.status(400).json({ error: "kind 'youtube' ya 'drive' hona chahiye" });
  const brand_id = q.brand_id || null;
  if (brand_id && !UUID.test(brand_id)) return res.status(400).json({ error: 'brand_id galat hai' });
  try {
    const { id, redirect: redirectUri } = oauthEnv();
    const state = signState({ kind, brand_id, ts: Date.now() });
    const params = new URLSearchParams({
      client_id: id,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPES[kind].join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'false',
      state,
    });
    return redirect(res, `${AUTH_URL}?${params}`);
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
