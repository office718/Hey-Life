-- Remote MCP server (/mcp) with OAuth 2.1: registered clients, one-time codes, tokens.
-- Secrets, codes and tokens are stored only as SHA-256 hashes.
create table oauth_clients (
  client_id text primary key,
  client_secret_hash text,
  client_name text not null default '',
  redirect_uris jsonb not null,
  auth_method text not null check (auth_method in ('none', 'client_secret_post', 'client_secret_basic')),
  created_at timestamptz not null default now()
);

create table oauth_codes (
  code_hash text primary key,
  client_id text not null references oauth_clients(client_id) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  scope text not null default '',
  resource text not null default '',
  expires_at timestamptz not null,
  used_at timestamptz
);

create table oauth_tokens (
  token_hash text primary key,
  kind text not null check (kind in ('access', 'refresh')),
  family text not null,
  client_id text not null references oauth_clients(client_id) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  scope text not null default '',
  resource text not null default '',
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create index oauth_tokens_family on oauth_tokens (family);
create index oauth_tokens_user on oauth_tokens (user_id);

-- Every write through the data API or the MCP server: who, when, what, and whether it was allowed.
create table audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  user_id integer,
  login text not null default '',
  source text not null,
  action text not null,
  collection text not null,
  doc_id text not null default '',
  outcome text not null,
  detail jsonb not null default '{}'::jsonb
);
create index audit_log_at on audit_log (at desc);

-- A Zoom meeting can be imported once.
create unique index documents_meetings_zoom on documents ((data->>'zoomMeetingId'))
  where collection = 'meetings' and coalesce(data->>'zoomMeetingId', '') <> '';
