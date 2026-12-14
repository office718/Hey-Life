-- Files for a Sunday (the Celebration slides): uploaded by the preacher or Michi, downloaded by social media.
create table if not exists files (
  id text primary key,
  week text not null,
  kind text not null default 'slides',
  name text not null,
  mime text not null,
  bytes bytea not null,
  created_by integer,
  person_id text,
  created_at timestamptz not null default now()
);
create index if not exists files_week on files (week);
