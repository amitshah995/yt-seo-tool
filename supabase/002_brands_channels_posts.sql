-- Run AFTER 001_clip_jobs.sql. Supabase SQL Editor mein ek baar run karein. Safe to re-run.

create table if not exists brands (
  id         uuid primary key default gen_random_uuid(),
  name       text not null unique,          -- jaise "Asort", "Dr Ashish Khare"
  rules      text not null default '',      -- brand voice / kya nahi kehna (SEO + moment picking mein use hota hai)
  created_at timestamptz not null default now()
);

create table if not exists channels (
  id                uuid primary key default gen_random_uuid(),
  brand_id          uuid references brands(id) on delete set null,
  yt_channel_id     text not null unique,
  title             text not null default '',
  refresh_token_enc text not null,          -- AES-256-GCM se encrypted, key TOKEN_ENC_KEY env mein
  status            text not null default 'connected' check (status in ('connected','needs_reauth','disabled')),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

-- Sirf ek row: wo Google account jiske Drive mein clips hain (drive.readonly)
create table if not exists drive_connection (
  id                int primary key default 1 check (id = 1),
  email             text,
  refresh_token_enc text not null,
  updated_at        timestamptz not null default now()
);

create table if not exists post_queue (
  id           uuid primary key default gen_random_uuid(),
  job_id       uuid not null references clip_jobs(id) on delete cascade,
  clip_name    text not null,               -- short_01
  drive_path   text not null,               -- My Drive ke andar mp4 ka path
  channel_id   uuid not null references channels(id) on delete cascade,
  title        text not null,
  description  text not null default '',    -- hashtags description ke end mein
  tags         jsonb not null default '[]',
  privacy      text not null default 'private' check (privacy in ('private','unlisted','public')),
  publish_at   timestamptz,                 -- null = turant upload; value = private upload + YouTube schedule
  status       text not null default 'queued' check (status in ('queued','uploading','uploaded','failed','cancelled')),
  attempts     int not null default 0,
  yt_video_id  text,
  error        text,
  locked_at    timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (job_id, clip_name, channel_id)    -- ek clip ek channel par do baar nahi
);

create index if not exists post_queue_status_publish on post_queue (status, publish_at);

alter table brands           enable row level security;
alter table channels         enable row level security;
alter table drive_connection enable row level security;
alter table post_queue       enable row level security;

-- Ek post uthana (poster ke liye). Atki hui 'uploading' rows ko wapas queue/failed karta hai.
create or replace function claim_next_post(
  p_stale_minutes int default 30,
  p_max_attempts int default 3
) returns setof post_queue
language plpgsql as $$
declare
  r post_queue;
begin
  update post_queue
     set status = 'failed',
         error = coalesce(error, '') || ' [upload atka, max attempts poore]',
         updated_at = now()
   where status = 'uploading'
     and locked_at < now() - make_interval(mins => p_stale_minutes)
     and attempts >= p_max_attempts;

  update post_queue
     set status = 'queued', updated_at = now()
   where status = 'uploading'
     and locked_at < now() - make_interval(mins => p_stale_minutes)
     and attempts < p_max_attempts;

  select * into r
    from post_queue
   where status = 'queued'
   order by coalesce(publish_at, created_at), created_at
   for update skip locked
   limit 1;

  if not found then
    return;
  end if;

  update post_queue
     set status = 'uploading', locked_at = now(), attempts = attempts + 1,
         error = null, updated_at = now()
   where id = r.id
   returning * into r;

  return next r;
end;
$$;

revoke all on function claim_next_post(int, int) from public, anon, authenticated;
