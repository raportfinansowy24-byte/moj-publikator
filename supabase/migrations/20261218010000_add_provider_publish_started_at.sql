-- Write-ahead marker for the non-idempotent Instagram media_publish side effect.
-- If the request outcome is ambiguous, the application must not replay it.
alter table public.shorts_publications
  add column if not exists provider_publish_started_at timestamptz;

comment on column public.shorts_publications.provider_publish_started_at is
  'Write-ahead timestamp set immediately before Instagram media_publish; prevents blind duplicate publish attempts.';
