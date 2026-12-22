-- Shorts worker queue: Supabase me SQL Editor mein poora ye file ek baar run karein.
-- Safe to re-run (create if not exists / create or replace).

create table if not exists clip_jobs (
  id             uuid primary key default gen_random_uuid(),
  brand          text not null default '',
  project        text not null default 'ShortsTool',   -- Drive (My Drive) ke andar output folder
  source_path    text not null,                        -- My Drive ke andar video ka path, jaise ShortsTool/inbox/ep1.mp4
  num_shorts     int  not null default 5 check (num_shorts between 1 and 50),
  language       text not null default 'hi',           -- Whisper language: hi, en, mr ...
  caption_script text not null default 'roman' check (caption_script in ('roman','native')),
  layout         text not null default 'blurfit' check (layout in ('blurfit','crop')),
  brand_rules    text not null default '',             -- is brand ke liye SEO/voice rules (kya nahi kehna)
  status         text not null default 'queued' check (status in ('queued','processing','done','failed')),
  attempts       int  not null default 0,
  worker_id      text,
  locked_at      timestamptz,
  progress       text not null default '',
  error          text,
  output         jsonb,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index if not exists clip_jobs_status_created on clip_jobs (status, created_at);

create table if not exists worker_heartbeat (
  worker_id text primary key,
  last_seen timestamptz not null default now(),
  info      jsonb
);

-- Browser (anon key) se koi data na padh sake: RLS on, koi policy nahi.
-- Service key RLS bypass karti hai, isliye Vercel API aur worker chalenge.
alter table clip_jobs        enable row level security;
alter table worker_heartbeat enable row level security;

-- Ek job uthana. Pehle atki hui (stale) jobs ko wapas queue mein daalta hai,
-- phir sabse purani queued job ko lock karke deta hai. SKIP LOCKED: do worker ek hi job nahi uthayenge.
create or replace function claim_next_job(
  p_worker text,
  p_stale_minutes int default 20,
  p_max_attempts int default 3
) returns setof clip_jobs
language plpgsql as $$
declare
  j clip_jobs;
begin
  update clip_jobs
     set status = 'failed',
         error = coalesce(error, '') || ' [worker disconnect, max attempts poore]',
         updated_at = now()
   where status = 'processing'
     and locked_at < now() - make_interval(mins => p_stale_minutes)
     and attempts >= p_max_attempts;

  update clip_jobs
     set status = 'queued', worker_id = null, updated_at = now()
   where status = 'processing'
     and locked_at < now() - make_interval(mins => p_stale_minutes)
     and attempts < p_max_attempts;

  select * into j
    from clip_jobs
   where status = 'queued'
   order by created_at
   for update skip locked
   limit 1;

  if not found then
    return;
  end if;

  update clip_jobs
     set status = 'processing',
         worker_id = p_worker,
         locked_at = now(),
         attempts = attempts + 1,
         error = null,
         progress = 'Worker ne job uthayi',
         updated_at = now()
   where id = j.id
   returning * into j;

  return next j;
end;
$$;

-- Kaam ke beech mein worker "main zinda hoon" batata hai. false aaye to lease chali gayi
-- (kisi aur ne job le li), worker ko ruk jaana chahiye.
create or replace function touch_job(
  p_id uuid,
  p_worker text,
  p_progress text default null
) returns boolean
language plpgsql as $$
declare
  n int;
begin
  update clip_jobs
     set locked_at = now(),
         progress = coalesce(p_progress, progress),
         updated_at = now()
   where id = p_id and worker_id = p_worker and status = 'processing';
  get diagnostics n = row_count;

  insert into worker_heartbeat (worker_id, last_seen, info)
  values (p_worker, now(), jsonb_build_object('job', p_id, 'progress', p_progress))
  on conflict (worker_id) do update
     set last_seen = now(), info = excluded.info;

  return n > 0;
end;
$$;

-- Ye functions sirf service key se chalein.
revoke all on function claim_next_job(text, int, int) from public, anon, authenticated;
revoke all on function touch_job(uuid, text, text)    from public, anon, authenticated;

-- Test job (pehle video Drive mein ShortsTool/inbox/ mein rakhein):
-- insert into clip_jobs (brand, project, source_path, num_shorts, language, brand_rules)
-- values ('Test', 'ShortsTool', 'ShortsTool/inbox/episode1.mp4', 3, 'hi',
--         'Koi guarantee ya medical claim nahi. Simple Hinglish.');
