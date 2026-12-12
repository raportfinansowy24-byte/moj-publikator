-- RF24 Shorts publisher schema.
-- This migration is committed for review only. Do not apply to production without explicit approval.

create table if not exists public.shorts_assets (
  id uuid primary key default gen_random_uuid(),
  source_job_id text not null unique,
  source_pipeline_run_id text,
  source_output_url text,
  filename text,
  sha256 text unique check (sha256 is null or sha256 ~ '^[a-f0-9]{64}$'),
  mime_type text check (mime_type is null or mime_type = 'video/mp4'),
  size_bytes bigint check (size_bytes is null or (size_bytes >= 1024 and size_bytes <= 104857600)),
  storage_bucket text not null default 'rf24-shorts',
  storage_path text unique,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  status text not null default 'metadata_missing' check (status in ('metadata_missing','received','pending_approval','approved','rejected','publishing','published','failed','needs_reconciliation')),
  telegram_chat_id text,
  telegram_message_id bigint,
  approved_by text,
  approved_at timestamptz,
  rejected_by text,
  rejected_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists shorts_assets_pipeline_run_uidx
  on public.shorts_assets(source_pipeline_run_id)
  where source_pipeline_run_id is not null;
create index if not exists shorts_assets_status_created_idx
  on public.shorts_assets(status, created_at desc);

create table if not exists public.shorts_events (
  id bigint generated always as identity primary key,
  asset_id uuid not null references public.shorts_assets(id) on delete restrict,
  event_type text not null,
  from_status text,
  to_status text,
  actor_type text not null default 'system',
  actor_id text,
  external_id text unique,
  details jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  created_at timestamptz not null default now()
);
create index if not exists shorts_events_asset_created_idx
  on public.shorts_events(asset_id, created_at desc);

create table if not exists public.shorts_publications (
  id uuid primary key default gen_random_uuid(),
  asset_id uuid not null references public.shorts_assets(id) on delete restrict,
  provider text not null,
  integration_id text not null,
  status text not null check (status in ('publishing','published','failed','needs_reconciliation')),
  attempt_count integer not null default 0 check (attempt_count between 0 and 2),
  postiz_post_id text unique,
  media_id text,
  media_path text,
  last_error text,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(asset_id, integration_id)
);
create index if not exists shorts_publications_asset_idx
  on public.shorts_publications(asset_id, created_at desc);

alter table public.shorts_assets enable row level security;
alter table public.shorts_events enable row level security;
alter table public.shorts_publications enable row level security;

revoke all on public.shorts_assets, public.shorts_events, public.shorts_publications from anon, authenticated;
grant all on public.shorts_assets, public.shorts_events, public.shorts_publications to service_role;
grant usage, select on sequence public.shorts_events_id_seq to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('rf24-shorts', 'rf24-shorts', false, 104857600, array['video/mp4']::text[])
on conflict (id) do update
set public = false,
    file_size_limit = 104857600,
    allowed_mime_types = array['video/mp4']::text[];
