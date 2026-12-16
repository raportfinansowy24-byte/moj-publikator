-- Store explicit per-platform consent separately from the generic content approval.
-- Review only; do not apply to a database without a separately approved migration step.
alter table public.shorts_assets
  add column if not exists platform_consents jsonb not null default '{}'::jsonb;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'shorts_assets_platform_consents_object'
  ) then
    alter table public.shorts_assets
      add constraint shorts_assets_platform_consents_object
      check (jsonb_typeof(platform_consents) = 'object');
  end if;
end $$;

comment on column public.shorts_assets.platform_consents is
  'Explicit per-platform consent recorded by the authorized Telegram approver; consent does not itself trigger publishing.';
