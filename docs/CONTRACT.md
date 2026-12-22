# Shorts pipeline: shared contract (sab engineers ke liye)

Repo: yt-seo-tool (static HTML + Vercel serverless `api/*.js` in ESM `export default async function handler`, Supabase REST, no build step).
Branch: `feature/shorts-pipeline`. Kisi ko apni file-ownership ke bahar ki file nahi badalni. SQL migrations (`supabase/*.sql`) aur `api/_lib/common.js` ka owner lead hai; kuch badalna ho to final report mein likho, khud mat badlo.

## Flow
Portal (portal.html) -> POST /api/jobs {create} -> `clip_jobs` row (queued)
Colab worker (worker/) -> RPC `claim_next_job` -> Groq transcript + moments + FFmpeg -> clips Drive mein `<project>/<job_id>/short_NN.mp4` + `shorts.json` + `shorts.csv`, `clip_jobs.output` mein metadata, status done
Portal -> job done dikhe -> user clips ke saath channel + time chunta hai -> POST /api/posts {enqueue} -> `post_queue`
Poster (api/posts.js action=run) -> RPC `claim_next_post` -> Drive se mp4 -> YouTube resumable upload (channel ke refresh token se) -> status uploaded

## Tables (supabase/001_clip_jobs.sql, 002_brands_channels_posts.sql: already written and tested)
- `clip_jobs`: id, brand, project, source_path, num_shorts, language, caption_script(roman|native), layout(blurfit|crop), caption_style(hormozi|pill|lime|oneword|clean|default; migration 003), brand_rules, status(queued|processing|done|failed), attempts, worker_id, locked_at, progress, error, output(jsonb), created_at, updated_at
- `worker_heartbeat`: worker_id, last_seen, info
- `brands`: id, name(unique), rules, created_at
- `channels`: id, brand_id, yt_channel_id(unique), title, refresh_token_enc, status(connected|needs_reauth|disabled), created_at, updated_at
- `drive_connection`: single row id=1: email, refresh_token_enc, updated_at
- `post_queue`: id, job_id, clip_name, drive_path, channel_id, title, description, tags(jsonb), privacy(private|unlisted|public), publish_at, status(queued|uploading|uploaded|failed|cancelled), attempts, yt_video_id, error, locked_at, created_at, updated_at; unique(job_id, clip_name, channel_id)
- RPCs: `claim_next_job(p_worker, p_stale_minutes, p_max_attempts)`, `touch_job(p_id, p_worker, p_progress) -> bool`, `claim_next_post(p_stale_minutes, p_max_attempts)`

## `clip_jobs.output` JSON (worker likhta hai, portal/posts padhte hain)
```json
{
  "folder": "ShortsTool/<job_id>",
  "shorts": [
    {"index": 1, "clip_name": "short_01", "file": "ShortsTool/<job_id>/short_01.mp4",
     "start": 12.3, "end": 58.1, "duration": 45.8, "hook": "...", "transcript": "clip mein bola gaya text (max 3000 chars)",
     "title": "...", "description": "...", "hashtags": ["#Shorts", "..."], "tags": ["..."]}
  ]
}
```
`file` My Drive ke andar relative path hai (wahi `post_queue.drive_path`).

## API (sab POST JSON, header `x-app-password`, response JSON; errors `{error}` + status code). Helpers: `api/_lib/common.js` (`sb`, `rpc`, `guard`, `fail`)
- `/api/jobs`: `{action:'create', brand, project?, source_path, num_shorts?, language?, caption_script?, caption_style?, layout?, brand_rules?}` -> `{job}`; if `brand_rules` empty, brand ke `brands.rules` use karo. `{action:'list', limit?, status?}` -> `{jobs}`; `{action:'get', id}` -> `{job}`; `{action:'retry', id}` (failed -> queued, attempts=0); `{action:'cancel', id}` (queued -> failed with error 'cancelled'); `{action:'worker'}` -> `{online: bool, workers:[{worker_id,last_seen,info}]}` (online = last_seen < 2 min)
- `/api/brands`: `{action:'list'|'upsert'|'delete', ...}`
- `/api/channels`: `{action:'list'}` -> channels (refresh_token_enc KABHI response mein nahi), `{action:'remove', id}`, `{action:'update', id, brand_id}`. GET `/api/oauth-start?kind=youtube|drive&brand_id=&p=<APP_PASSWORD>` -> Google consent redirect (access_type=offline, prompt=consent); GET `/api/oauth-callback` -> token exchange, encrypt, save, redirect `/portal.html?connected=...`
- `/api/posts`: `{action:'enqueue', job_id, items:[{clip_name, channel_id, publish_at?, privacy?, title?, description?, tags?}]}` (title/description/tags default `clip_jobs.output.shorts[]` se), `{action:'list', job_id?, status?}`, `{action:'retry', id}`, `{action:'cancel', id}`, `{action:'run', max?}` (due posts upload karta hai; cron/worker/portal button isko call karega)
- `/api/shorts-seo`: `{transcript, brand, rules, language, roman?, hook?}` -> `{title, description, hashtags, tags}`
- `/api/shorts-seo` with `full:true` (+ `channel_id` uuid, optional `cmin`/`cmax`): purane SEO tool jaisa lamba description (FAQs + hashtags, max 4950 bytes), tags; channel ki Knowledge `yts_kb` se -> `{title, description, tags, hashtags, chars, bytes, kb_used}`

## Env vars (Vercel)
`SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `APP_PASSWORD`, `ANTHROPIC_API_KEY`, `MODEL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `OAUTH_REDIRECT_URI`, `TOKEN_ENC_KEY` (32 bytes base64)
Worker (Colab Secrets): `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `GROQ_API_KEY`

## Rules
- Koi secret/token/key code ya logs mein nahi. Refresh tokens sirf encrypted.
- YouTube upload default `privacy: private` (aur `publish_at` ho to private + `status.publishAt`).
- Koi real network call (Supabase/Google/Groq/YouTube) tests mein nahi: mock karo. Jo real service par test nahi hua, report mein "untested" likho.
- Local Postgres test ke liye: server already chal raha hai: `psql -h /tmp/pg -p 5433 -U postgres`. Apna alag database banao (naam: `test_<tumhara_role>`), migrations `supabase/00*.sql` usme apply karo. Roles anon/authenticated pehle se bane hain.
- Code mein comments Hinglish ya English, UI text Hinglish (jaise baaki app mein hai).
- Kaam khatam karke short final report likho: kya banaya (files), kaise test kiya (commands + result), kya untested hai, kya assumptions/risks hain.
