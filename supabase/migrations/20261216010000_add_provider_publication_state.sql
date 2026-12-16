-- Provider-neutral durable publication state.
-- Review/test environments only. Never apply to production without explicit owner approval.
-- The application encrypts resumable upload session URIs before writing them here.

alter table public.shorts_publications
  add column if not exists idempotency_key text,
  add column if not exists provider_upload_id text,
  add column if not exists provider_container_id text,
  add column if not exists provider_publish_id text,
  add column if not exists upload_session_ciphertext text,
  add column if not exists reconciliation_attempt_count integer not null default 0,
  add column if not exists last_reconciled_at timestamptz;

-- Backfill existing rows with stable legacy keys before enforcing NOT NULL.
update public.shorts_publications
set idempotency_key = 'legacy:' || id::text
where idempotency_key is null;

alter table public.shorts_publications
  alter column idempotency_key set not null;

create unique index if not exists shorts_publications_idempotency_key_uidx
  on public.shorts_publications(idempotency_key);

create unique index if not exists shorts_publications_provider_upload_uidx
  on public.shorts_publications(provider, provider_upload_id)
  where provider_upload_id is not null;

create unique index if not exists shorts_publications_provider_publish_uidx
  on public.shorts_publications(provider, provider_publish_id)
  where provider_publish_id is not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'shorts_publications_reconciliation_attempts_range'
  ) then
    alter table public.shorts_publications
      add constraint shorts_publications_reconciliation_attempts_range
      check (reconciliation_attempt_count between 0 and 10);
  end if;
end $$;

comment on column public.shorts_publications.idempotency_key is
  'Stable application-generated key persisted before any provider side effect.';
comment on column public.shorts_publications.upload_session_ciphertext is
  'Versioned AES-256-GCM envelope; plaintext session URI must never be stored or logged.';
comment on column public.shorts_publications.provider_upload_id is
  'Provider upload/session identifier, when distinct from the encrypted resumable session URI.';
comment on column public.shorts_publications.provider_container_id is
  'Provider media/container identifier used for asynchronous processing.';
comment on column public.shorts_publications.provider_publish_id is
  'Provider publish operation identifier used for status reconciliation.';
