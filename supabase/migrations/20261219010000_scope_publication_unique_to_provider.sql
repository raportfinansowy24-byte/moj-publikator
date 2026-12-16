-- A platform-specific integration ID may legitimately be the same string
-- across YouTube, TikTok and Instagram. Scope uniqueness to the provider.
alter table public.shorts_publications
  drop constraint if exists shorts_publications_asset_id_integration_id_key;

create unique index if not exists shorts_publications_asset_provider_integration_uidx
  on public.shorts_publications(asset_id, provider, integration_id);

comment on index public.shorts_publications_asset_provider_integration_uidx is
  'One publication per asset, provider and integration; provider namespaces must not collide.';
