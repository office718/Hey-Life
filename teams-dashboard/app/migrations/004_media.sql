-- Image library: pictures generated or uploaded for newsletter, social media and slides, kept for reuse.
create table if not exists media (
  id text primary key,
  mime text not null,
  bytes bytea not null,
  title text not null default '',
  tags text not null default '',
  prompt text not null default '',
  source text not null default 'upload',
  width integer,
  height integer,
  created_by integer,
  person_id text,
  created_at timestamptz not null default now()
);
create index if not exists media_created_at on media (created_at desc);
