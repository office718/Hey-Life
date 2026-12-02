-- Server-side settings an admin can set in the app (for example the Anthropic API key).
-- Kept apart from "documents" so the data API can never read them.
create table if not exists app_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now(),
  updated_by integer
);
