-- 003: caption_style (word-by-word highlight caption ka look). Safe to run more than once.
alter table clip_jobs add column if not exists caption_style text not null default 'hormozi';
alter table clip_jobs drop constraint if exists clip_jobs_caption_style_check;
alter table clip_jobs add constraint clip_jobs_caption_style_check
  check (caption_style in ('hormozi','pill','lime','oneword','clean','default'));
