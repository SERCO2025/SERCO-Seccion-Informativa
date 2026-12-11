-- Fundamento aditivo para aprobación por versión y asociaciones editoriales versionadas.
-- No altera media_files ni gallery_items. No ejecuta publicación ni aprueba versiones históricas.
-- Las asociaciones existentes se copian únicamente a la versión que ya está publicada.

alter table public.article_versions
  add column if not exists workflow_status text not null default 'draft',
  add column if not exists approved_by uuid references auth.users(id) on delete set null,
  add column if not exists approved_at timestamptz,
  add column if not exists approval_metadata jsonb not null default '{}'::jsonb;

alter table public.article_versions
  drop constraint if exists article_versions_workflow_status_check,
  add constraint article_versions_workflow_status_check
    check (workflow_status in ('draft','review','approved','rejected','legacy_published'));

-- La versión pública previa se etiqueta como legado, nunca como aprobación histórica.
update public.article_versions v
set workflow_status = 'legacy_published'
from public.articles a
where a.published_version_id = v.id
  and v.workflow_status = 'draft';

create table if not exists public.article_version_approval_events (
  id uuid primary key default gen_random_uuid(),
  article_id uuid not null references public.articles(id) on delete cascade,
  article_version_id uuid not null references public.article_versions(id) on delete cascade,
  actor_id uuid references auth.users(id) on delete set null,
  event_type text not null check (event_type in ('approved','rejected','approval_revoked')),
  reason text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists article_version_approval_events_version_idx
  on public.article_version_approval_events(article_version_id, created_at desc);

create table if not exists public.article_version_categories (
  article_version_id uuid not null references public.article_versions(id) on delete cascade,
  category_id uuid not null references public.categories(id) on delete restrict,
  is_primary boolean not null default false,
  inherited_from_legacy boolean not null default false,
  created_at timestamptz not null default now(),
  primary key(article_version_id, category_id)
);
create index if not exists article_version_categories_category_idx
  on public.article_version_categories(category_id);

create table if not exists public.article_version_tags (
  article_version_id uuid not null references public.article_versions(id) on delete cascade,
  tag_id uuid not null references public.tags(id) on delete restrict,
  inherited_from_legacy boolean not null default false,
  created_at timestamptz not null default now(),
  primary key(article_version_id, tag_id)
);
create index if not exists article_version_tags_tag_idx
  on public.article_version_tags(tag_id);

create table if not exists public.article_version_sources (
  id uuid primary key default gen_random_uuid(),
  article_version_id uuid not null references public.article_versions(id) on delete cascade,
  legacy_source_id uuid references public.article_sources(id) on delete set null,
  title text not null,
  source_type text not null default 'website',
  source_url text not null,
  author text,
  published_date date,
  metadata jsonb not null default '{}'::jsonb,
  inherited_from_legacy boolean not null default false,
  created_at timestamptz not null default now(),
  constraint article_version_sources_title_nonempty check(length(trim(title)) > 0),
  constraint article_version_sources_url_http check(source_url ~* '^https?://')
);
create index if not exists article_version_sources_version_idx
  on public.article_version_sources(article_version_id, created_at);

create table if not exists public.article_version_assets (
  id uuid primary key default gen_random_uuid(),
  article_version_id uuid not null references public.article_versions(id) on delete cascade,
  legacy_asset_id uuid references public.article_assets(id) on delete set null,
  bucket_id text not null,
  storage_path text not null,
  original_name text not null,
  mime_type text,
  size_bytes bigint,
  alt_text text not null,
  description text not null,
  source_url text,
  author text,
  license text not null,
  keywords text[] not null default '{}',
  category text,
  captured_at date,
  metadata jsonb not null default '{}'::jsonb,
  inherited_from_legacy boolean not null default false,
  created_at timestamptz not null default now(),
  constraint article_version_assets_alt_nonempty check(length(trim(alt_text)) > 0),
  constraint article_version_assets_description_nonempty check(length(trim(description)) > 0),
  constraint article_version_assets_license_nonempty check(length(trim(license)) > 0)
);
create index if not exists article_version_assets_version_idx
  on public.article_version_assets(article_version_id);

create table if not exists public.article_version_relations (
  article_version_id uuid not null references public.article_versions(id) on delete cascade,
  related_article_id uuid not null references public.articles(id) on delete restrict,
  relation_type text not null default 'related',
  inherited_from_legacy boolean not null default false,
  created_at timestamptz not null default now(),
  primary key(article_version_id, related_article_id, relation_type)
);
create index if not exists article_version_relations_related_idx
  on public.article_version_relations(related_article_id);

-- La relación versionada apunta a la biblioteca compartida, sin modificarla.
create table if not exists public.article_version_media_links (
  id uuid primary key default gen_random_uuid(),
  article_version_id uuid not null references public.article_versions(id) on delete cascade,
  media_file_id uuid not null references public.media_files(id) on delete restrict,
  section_key text not null default 'body',
  sort_order integer not null default 0,
  alt_text_override text,
  caption text,
  display_mode text not null default 'inline',
  metadata jsonb not null default '{}'::jsonb,
  inherited_from_legacy boolean not null default false,
  created_at timestamptz not null default now(),
  constraint article_version_media_section_nonempty check(length(trim(section_key)) > 0),
  constraint article_version_media_display_mode_check check(display_mode in ('inline','wide','gallery','download')),
  constraint article_version_media_unique unique(article_version_id, media_file_id, section_key)
);
create index if not exists article_version_media_version_order_idx
  on public.article_version_media_links(article_version_id, section_key, sort_order, created_at);
create index if not exists article_version_media_file_idx
  on public.article_version_media_links(media_file_id);

-- Backfill acotado: solo snapshots asociados a la versión pública vigente.
insert into public.article_version_categories(article_version_id,category_id,is_primary,inherited_from_legacy)
select a.published_version_id,ac.category_id,ac.is_primary,true
from public.articles a
join public.article_categories ac on ac.article_id=a.id
where a.status='published' and a.published_version_id is not null
on conflict(article_version_id,category_id) do nothing;

insert into public.article_version_tags(article_version_id,tag_id,inherited_from_legacy)
select a.published_version_id,at.tag_id,true
from public.articles a
join public.article_tags at on at.article_id=a.id
where a.status='published' and a.published_version_id is not null
on conflict(article_version_id,tag_id) do nothing;

insert into public.article_version_sources(
  article_version_id,legacy_source_id,title,source_type,source_url,author,published_date,metadata,inherited_from_legacy
)
select a.published_version_id,s.id,s.title,s.source_type,s.source_url,s.author,s.published_date,s.metadata,true
from public.articles a
join public.article_sources s on s.article_id=a.id
where a.status='published' and a.published_version_id is not null;

insert into public.article_version_assets(
  article_version_id,legacy_asset_id,bucket_id,storage_path,original_name,mime_type,size_bytes,
  alt_text,description,source_url,author,license,keywords,category,captured_at,metadata,inherited_from_legacy
)
select a.published_version_id,x.id,x.bucket_id,x.storage_path,x.original_name,x.mime_type,x.size_bytes,
  x.alt_text,x.description,x.source_url,x.author,x.license,x.keywords,x.category,x.captured_at,x.metadata,true
from public.articles a
join public.article_assets x on x.article_id=a.id
where a.status='published' and a.published_version_id is not null;

insert into public.article_version_relations(article_version_id,related_article_id,relation_type,inherited_from_legacy)
select a.published_version_id,r.related_article_id,r.relation_type,true
from public.articles a
join public.article_relations r on r.article_id=a.id
where a.status='published' and a.published_version_id is not null
on conflict(article_version_id,related_article_id,relation_type) do nothing;

insert into public.article_version_media_links(
  article_version_id,media_file_id,section_key,sort_order,alt_text_override,caption,display_mode,metadata,inherited_from_legacy
)
select a.published_version_id,l.media_file_id,l.section_key,l.sort_order,l.alt_text_override,l.caption,l.display_mode,l.metadata,true
from public.articles a
join public.article_asset_links l on l.article_id=a.id
where a.status='published' and a.published_version_id is not null
on conflict(article_version_id,media_file_id,section_key) do nothing;

alter table public.article_version_approval_events enable row level security;
alter table public.article_version_categories enable row level security;
alter table public.article_version_tags enable row level security;
alter table public.article_version_sources enable row level security;
alter table public.article_version_assets enable row level security;
alter table public.article_version_relations enable row level security;
alter table public.article_version_media_links enable row level security;

revoke all on public.article_version_approval_events,
  public.article_version_categories,public.article_version_tags,public.article_version_sources,
  public.article_version_assets,public.article_version_relations,public.article_version_media_links
from public,anon,authenticated;

grant select,insert,update,delete on public.article_version_approval_events,
  public.article_version_categories,public.article_version_tags,public.article_version_sources,
  public.article_version_assets,public.article_version_relations,public.article_version_media_links
to service_role;
