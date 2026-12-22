// GET /api/oauth-callback?code=...&state=...  (Google yahin wapas bhejta hai)
// Token exchange -> refresh token encrypt -> channels / drive_connection mein upsert -> portal par redirect.
// Redirect mein sirf chhote safe codes jaate hain, token kabhi nahi.
import { sb } from './_lib/common.js';
import { encrypt, verifyState } from './_lib/crypto.js';
import { exchangeCode, getMyChannel, getDriveEmail, redirect, queryOf, SCOPES } from './_lib/google.js';

const UPSERT = { Prefer: 'resolution=merge-duplicates,return=minimal' };
const done = (res, qs) => redirect(res, `/portal.html?${qs}`);
const err = (res, code) => done(res, `error=${code}`);

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  const q = queryOf(req);
  try {
    if (q.error) return err(res, q.error === 'access_denied' ? 'consent_denied' : 'google_error');

    let st;
    try { st = verifyState(q.state); } catch (e) { return err(res, e.code === 'state_expired' ? 'state_expired' : 'bad_state'); }
    if (st.kind !== 'youtube' && st.kind !== 'drive') return err(res, 'bad_state');
    if (!q.code) return err(res, 'no_code');

    const tokens = await exchangeCode(q.code);
    if (!tokens.refresh_token) return err(res, 'no_refresh_token'); // purana access hataake dobara try karein
    // Google granular consent: user checkbox hata sakta hai
    const granted = String(tokens.scope || '').split(' ');
    if (!SCOPES[st.kind].every(s => granted.includes(s))) return err(res, 'missing_scope');

    const enc = encrypt(tokens.refresh_token);
    const now = new Date().toISOString();

    if (st.kind === 'youtube') {
      const ch = await getMyChannel(tokens.access_token);
      const row = { yt_channel_id: ch.id, title: ch.title, refresh_token_enc: enc, status: 'connected', updated_at: now };
      if (st.brand_id) row.brand_id = st.brand_id; // re-connect par purana brand na mite
      await sb('channels?on_conflict=yt_channel_id', { method: 'POST', headers: UPSERT, body: JSON.stringify(row) });
      return done(res, 'connected=youtube');
    }

    const email = await getDriveEmail(tokens.access_token);
    await sb('drive_connection?on_conflict=id', {
      method: 'POST', headers: UPSERT,
      body: JSON.stringify({ id: 1, email, refresh_token_enc: enc, updated_at: now }),
    });
    return done(res, 'connected=drive');
  } catch (e) {
    // Sirf code log hota hai, message/body nahi (kisi bhi token se bachne ke liye)
    console.error('oauth-callback failed:', e && e.code ? e.code : 'error');
    const map = { token_exchange: 'token_exchange', no_channel: 'no_channel', config: 'server_config' };
    return err(res, map[e && e.code] || 'save_failed');
  }
}
