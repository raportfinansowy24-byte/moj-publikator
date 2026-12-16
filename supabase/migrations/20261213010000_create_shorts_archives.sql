-- Durable per-destination archive state for RF24 Shorts.
-- Review only: do not apply to production without explicit approval.

create table if not exists public.shorts_archives (
  id uuid primary key default gen_random_uuid(),
  asset_id uuid not null references public.shorts_assets(id) on delete restrict,
  destination text not null check (destination = 'google_drive'),
  status text not null default 'pending'
    check (status in ('pending','uploading','archived','failed','needs_reconciliation')),
  drive_folder_id text,
  drive_file_id text unique,
  drive_metadata_file_id text unique,
  checksum_sha256 text check (checksum_sha256 is null or checksum_sha256 ~ '^[a-f0-9]{64}$'),
  attempt_count integer not null default 0 check (attempt_count between 0 and 3),
  last_error text,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (asset_id, destination)
);

create index if not exists shorts_archives_status_updated_idx
  on public.shorts_archives(status, updated_at desc);

alter table public.shorts_archives enable row level security;
revoke all on public.shorts_archives from anon, authenticated;
grant all on public.shorts_archives to service_role;

-- Provider-neutral publication identifiers. Legacy Postiz identifiers remain
-- available during the adapter transition and are not rewritten by this migration.
alter table public.shorts_publications
  add column if not exists external_post_id text,
  add column if not exists external_media_id text,
  add column if not exists external_url text;

create unique index if not exists shorts_publications_external_post_uidx
  on public.shorts_publications(external_post_id)
  where external_post_id is not null;

-- Bind a human approval to the exact media and metadata snapshot reviewed.
alter table public.shorts_assets
  add column if not exists approved_sha256 text,
  add column if not exists approved_metadata_sha256 text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'shorts_assets_approved_sha256_format') then
    alter table public.shorts_assets add constraint shorts_assets_approved_sha256_format
      check (approved_sha256 is null or approved_sha256 ~ '^[a-f0-9]{64}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'shorts_assets_approved_metadata_sha256_format') then
    alter table public.shorts_assets add constraint shorts_assets_approved_metadata_sha256_format
      check (approved_metadata_sha256 is null or approved_metadata_sha256 ~ '^[a-f0-9]{64}$');
  end if;
end $$;
