-- Persistencia editorial transaccional por versión.
-- El documento y todas sus asociaciones se guardan en una sola transacción.
-- La aprobación y la publicación son operaciones separadas y explícitas.
-- No modifica media_files ni gallery_items.

alter table public.article_version_approval_events
  drop constraint if exists article_version_approval_events_event_type_check,
  add constraint article_version_approval_events_event_type_check
    check (event_type in ('approved','rejected','approval_revoked','published'));

alter table public.article_version_assets
  add column if not exists rights_status text not null default 'unverified';

alter table public.article_version_assets
  drop constraint if exists article_version_assets_rights_status_check,
  add constraint article_version_assets_rights_status_check
    check (rights_status in ('unverified','verified','permission_granted','public_domain','restricted'));

create or replace function public.save_article_bundle(p_article_id uuid,p_document jsonb,p_chunks jsonb)
returns jsonb
language plpgsql
security invoker
set search_path=pg_catalog,public,extensions
as $function$
declare
  v_article_id uuid;
  v_version_id uuid;
  v_version_number integer;
  v_public_id text;
  v_status text;
  v_category text;
  v_tag text;
  v_item jsonb;
  v_chunk jsonb;
  v_category_id uuid;
  v_tag_id uuid;
  v_related_id uuid;
  v_slug text;
  v_content_json jsonb;
  v_search_text text;
  v_rights text;
begin
  if jsonb_typeof(p_document)<>'object' then raise exception 'INVALID_DOCUMENT: Se esperaba un documento JSON.'; end if;
  if length(trim(coalesce(p_document->>'title','')))<5 then raise exception 'VALIDATION: El título debe contener al menos 5 caracteres.'; end if;
  if length(trim(coalesce(p_document->>'summary','')))<30 then raise exception 'VALIDATION: El resumen ejecutivo debe contener al menos 30 caracteres.'; end if;
  if length(trim(coalesce(p_document->>'content_text','')))<80 then raise exception 'VALIDATION: El contenido íntegro debe contener al menos 80 caracteres.'; end if;
  if length(trim(coalesce(p_document->>'author_name','')))=0 then raise exception 'VALIDATION: Falta el responsable editorial.'; end if;
  if length(trim(coalesce(p_document->>'specialty','')))=0 then raise exception 'VALIDATION: Falta la especialidad principal.'; end if;
  if jsonb_typeof(coalesce(p_document->'categories','[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_document->'categories','[]'::jsonb))=0 then raise exception 'VALIDATION: Agrega al menos una categoría.'; end if;
  if jsonb_typeof(coalesce(p_document->'sources','[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_document->'sources','[]'::jsonb))=0 then raise exception 'VALIDATION: Agrega al menos una fuente.'; end if;
  if jsonb_typeof(coalesce(p_chunks,'[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_chunks,'[]'::jsonb))=0 then raise exception 'VALIDATION: No se generaron fragmentos de búsqueda.'; end if;

  v_status:=coalesce(p_document->>'status','draft');
  if v_status not in('draft','review') then
    raise exception 'VALIDATION: Guardar solo admite borrador o revisión. La aprobación y publicación son acciones separadas.';
  end if;
  v_slug:=trim(both '-' from regexp_replace(lower(extensions.unaccent(coalesce(p_document->>'slug',p_document->>'title'))),'[^a-z0-9]+','-','g'));
  if v_slug='' then raise exception 'VALIDATION: No se pudo generar el slug.'; end if;

  v_content_json:=p_document-'sources'-'categories'-'tags'-'assets'-'relations'-'media_links';
  v_search_text:=coalesce(p_document->>'content_text','');

  if p_article_id is null then
    insert into public.articles(
      slug,title,summary,content_type,status,author_name,origin,specialty,featured,
      ai_retrieval_enabled,search_metadata,editorial_metadata
    ) values(
      v_slug,trim(p_document->>'title'),trim(p_document->>'summary'),
      coalesce(p_document->>'content_type','article'),v_status,
      trim(p_document->>'author_name'),coalesce(p_document->>'origin','manual'),
      trim(p_document->>'specialty'),coalesce((p_document->>'featured')::boolean,false),
      coalesce((p_document->>'ai_retrieval_enabled')::boolean,true),
      coalesce(p_document->'search_metadata','{}'::jsonb),
      coalesce(p_document->'editorial_metadata','{}'::jsonb)
    ) returning id,public_id into v_article_id,v_public_id;
    v_version_number:=1;
  else
    select id,public_id into v_article_id,v_public_id
    from public.articles where id=p_article_id for update;
    if v_article_id is null then raise exception 'NOT_FOUND: La publicación solicitada no existe.'; end if;
    select coalesce(max(version_number),0)+1 into v_version_number
    from public.article_versions where article_id=v_article_id;

    -- Los metadatos globales solo reflejan el borrador cuando aún no hay versión pública.
    -- Una edición en revisión nunca altera el snapshot público vigente.
    update public.articles set
      slug=v_slug,title=trim(p_document->>'title'),summary=trim(p_document->>'summary'),
      content_type=coalesce(p_document->>'content_type','article'),status=v_status,
      author_name=trim(p_document->>'author_name'),origin=coalesce(p_document->>'origin','manual'),
      specialty=trim(p_document->>'specialty'),
      featured=coalesce((p_document->>'featured')::boolean,false),
      ai_retrieval_enabled=coalesce((p_document->>'ai_retrieval_enabled')::boolean,true),
      search_metadata=coalesce(p_document->'search_metadata','{}'::jsonb),
      editorial_metadata=coalesce(p_document->'editorial_metadata','{}'::jsonb),
      updated_at=now()
    where id=v_article_id and published_version_id is null;
  end if;

  insert into public.article_versions(
    article_id,version_number,content_json,search_text,change_summary,created_by,workflow_status
  ) values(
    v_article_id,v_version_number,v_content_json,v_search_text,
    nullif(p_document->>'change_summary',''),nullif(p_document->>'created_by','')::uuid,v_status
  ) returning id into v_version_id;

  for v_chunk in select value from jsonb_array_elements(p_chunks) loop
    insert into public.content_chunks(article_version_id,chunk_index,heading,content,metadata)
    values(v_version_id,(v_chunk->>'chunk_index')::integer,nullif(v_chunk->>'heading',''),
      trim(v_chunk->>'content'),coalesce(v_chunk->'metadata','{}'::jsonb));
  end loop;

  update public.articles set updated_at=now() where id=v_article_id;

  for v_category in select jsonb_array_elements_text(coalesce(p_document->'categories','[]'::jsonb)) loop
    v_slug:=trim(both '-' from regexp_replace(lower(extensions.unaccent(trim(v_category))),'[^a-z0-9]+','-','g'));
    insert into public.categories(name,slug) values(trim(v_category),v_slug)
      on conflict(slug) do update set name=excluded.name,updated_at=now()
      returning id into v_category_id;
    insert into public.article_version_categories(article_version_id,category_id,is_primary)
      values(v_version_id,v_category_id,v_category=p_document->>'specialty')
      on conflict(article_version_id,category_id) do update set is_primary=excluded.is_primary,inherited_from_legacy=false;
  end loop;

  for v_tag in select jsonb_array_elements_text(coalesce(p_document->'tags','[]'::jsonb)) loop
    v_slug:=trim(both '-' from regexp_replace(lower(extensions.unaccent(trim(v_tag))),'[^a-z0-9]+','-','g'));
    insert into public.tags(name,slug) values(trim(v_tag),v_slug)
      on conflict(slug) do update set name=excluded.name returning id into v_tag_id;
    insert into public.article_version_tags(article_version_id,tag_id)
      values(v_version_id,v_tag_id) on conflict(article_version_id,tag_id) do nothing;
  end loop;

  for v_item in select value from jsonb_array_elements(coalesce(p_document->'sources','[]'::jsonb)) loop
    if length(trim(coalesce(v_item->>'title','')))=0 or coalesce(v_item->>'source_url','') !~* '^https?://' then
      raise exception 'VALIDATION: Cada fuente requiere título y URL HTTP/HTTPS.';
    end if;
    insert into public.article_version_sources(
      article_version_id,title,source_type,source_url,author,published_date,metadata
    ) values(
      v_version_id,trim(v_item->>'title'),coalesce(v_item->>'source_type','website'),
      trim(v_item->>'source_url'),nullif(v_item->>'author',''),
      nullif(v_item->>'published_date','')::date,coalesce(v_item->'metadata','{}'::jsonb)
    );
  end loop;

  for v_item in select value from jsonb_array_elements(coalesce(p_document->'assets','[]'::jsonb)) loop
    if length(trim(coalesce(v_item->>'storage_path','')))=0
      or length(trim(coalesce(v_item->>'original_name','')))=0
      or length(trim(coalesce(v_item->>'alt_text','')))=0
      or length(trim(coalesce(v_item->>'description','')))=0
      or length(trim(coalesce(v_item->>'license','')))=0
      or coalesce(v_item->>'source_url','') !~* '^https?://'
      or jsonb_typeof(coalesce(v_item->'keywords','[]'::jsonb))<>'array'
      or jsonb_array_length(coalesce(v_item->'keywords','[]'::jsonb))=0 then
      raise exception 'VALIDATION: Cada recurso requiere archivo, texto alternativo, descripción, licencia, URL de procedencia HTTP/HTTPS y al menos una palabra clave.';
    end if;
    insert into public.article_version_assets(
      article_version_id,bucket_id,storage_path,original_name,mime_type,size_bytes,alt_text,
      description,source_url,author,license,keywords,category,captured_at,metadata,rights_status
    ) values(
      v_version_id,coalesce(v_item->>'bucket_id','serco-publicaciones'),trim(v_item->>'storage_path'),
      trim(v_item->>'original_name'),nullif(v_item->>'mime_type',''),
      nullif(v_item->>'size_bytes','')::bigint,trim(v_item->>'alt_text'),trim(v_item->>'description'),
      nullif(v_item->>'source_url',''),nullif(v_item->>'author',''),trim(v_item->>'license'),
      array(select jsonb_array_elements_text(coalesce(v_item->'keywords','[]'::jsonb))),
      nullif(v_item->>'category',''),nullif(v_item->>'captured_at','')::date,
      coalesce(v_item->'metadata','{}'::jsonb),coalesce(v_item->>'rights_status','unverified')
    );
  end loop;

  for v_item in select value from jsonb_array_elements(coalesce(p_document->'relations','[]'::jsonb)) loop
    select id into v_related_id from public.articles where public_id=v_item->>'public_id';
    if v_related_id is not null and v_related_id<>v_article_id then
      insert into public.article_version_relations(article_version_id,related_article_id,relation_type)
      values(v_version_id,v_related_id,coalesce(v_item->>'relation_type','related'))
      on conflict(article_version_id,related_article_id,relation_type) do nothing;
    end if;
  end loop;

  for v_item in select value from jsonb_array_elements(coalesce(p_document->'media_links','[]'::jsonb)) loop
    select rights_status into v_rights from public.media_files
    where id=(v_item->>'media_file_id')::uuid;
    if v_rights is null then raise exception 'MEDIA_FILE_NOT_FOUND'; end if;
    if v_rights not in('verified','permission_granted','public_domain') then
      raise exception 'MEDIA_RIGHTS_NOT_APPROVED';
    end if;
    insert into public.article_version_media_links(
      article_version_id,media_file_id,section_key,sort_order,alt_text_override,caption,display_mode,metadata
    ) values(
      v_version_id,(v_item->>'media_file_id')::uuid,
      coalesce(nullif(trim(v_item->>'section_key'),''),'body'),
      coalesce((v_item->>'sort_order')::integer,0),
      nullif(trim(v_item->>'alt_text_override'),''),nullif(trim(v_item->>'caption'),''),
      coalesce(nullif(v_item->>'display_mode',''),'inline'),coalesce(v_item->'metadata','{}'::jsonb)
    );
  end loop;

  return jsonb_build_object(
    'article_id',v_article_id,'public_id',v_public_id,'version_id',v_version_id,
    'version_number',v_version_number,'status',v_status,
    'published_version_id',(select published_version_id from public.articles where id=v_article_id)
  );
end;
$function$;

create or replace function public.approve_article_version(
  p_article_id uuid,p_version_id uuid,p_actor_id uuid,p_reason text default null
)
returns jsonb
language plpgsql
security invoker
set search_path=pg_catalog,public
as $function$
declare v_status text;
begin
  if p_actor_id is null then raise exception 'APPROVAL_ACTOR_REQUIRED'; end if;
  perform 1 from public.articles where id=p_article_id for update;
  if not found then raise exception 'ARTICLE_NOT_FOUND'; end if;
  select workflow_status into v_status from public.article_versions
  where id=p_version_id and article_id=p_article_id for update;
  if not found then raise exception 'ARTICLE_VERSION_NOT_FOUND'; end if;
  if (select max(version_number) from public.article_versions where article_id=p_article_id)
     <> (select version_number from public.article_versions where id=p_version_id) then
    raise exception 'APPROVAL_VERSION_NOT_LATEST';
  end if;
  if v_status not in('draft','review') then raise exception 'VERSION_NOT_APPROVABLE'; end if;

  update public.article_versions set workflow_status='approved',approved_by=p_actor_id,
    approved_at=now(),approval_metadata=jsonb_build_object('reason',nullif(trim(p_reason),'')),
    content_json=content_json
  where id=p_version_id;
  insert into public.article_version_approval_events(article_id,article_version_id,actor_id,event_type,reason)
  values(p_article_id,p_version_id,p_actor_id,'approved',nullif(trim(p_reason),''));
  return jsonb_build_object('article_id',p_article_id,'version_id',p_version_id,'workflow_status','approved');
end;
$function$;

create or replace function public.reject_article_version(
  p_article_id uuid,p_version_id uuid,p_actor_id uuid,p_reason text
)
returns jsonb
language plpgsql
security invoker
set search_path=pg_catalog,public
as $function$
declare v_status text;
begin
  if p_actor_id is null then raise exception 'REJECTION_ACTOR_REQUIRED'; end if;
  if nullif(trim(p_reason),'') is null then raise exception 'REJECTION_REASON_REQUIRED'; end if;
  perform 1 from public.articles where id=p_article_id for update;
  if not found then raise exception 'ARTICLE_NOT_FOUND'; end if;
  select workflow_status into v_status from public.article_versions
  where id=p_version_id and article_id=p_article_id for update;
  if not found then raise exception 'ARTICLE_VERSION_NOT_FOUND'; end if;
  if (select max(version_number) from public.article_versions where article_id=p_article_id)
     <> (select version_number from public.article_versions where id=p_version_id) then
    raise exception 'REJECTION_VERSION_NOT_LATEST';
  end if;
  if v_status not in('draft','review') then raise exception 'VERSION_NOT_REJECTABLE'; end if;

  update public.article_versions set workflow_status='rejected',
    approved_by=null,approved_at=null,
    approval_metadata=jsonb_build_object('rejection_reason',trim(p_reason))
  where id=p_version_id;
  insert into public.article_version_approval_events(article_id,article_version_id,actor_id,event_type,reason)
  values(p_article_id,p_version_id,p_actor_id,'rejected',trim(p_reason));
  return jsonb_build_object('article_id',p_article_id,'version_id',p_version_id,'workflow_status','rejected');
end;
$function$;

create or replace function public.publish_article_version(
  p_article_id uuid,p_version_id uuid,p_actor_id uuid
)
returns jsonb
language plpgsql
security invoker
set search_path=pg_catalog,public
as $function$
declare
  v_version public.article_versions%rowtype;
  v_doc jsonb;
  v_count integer;
begin
  if p_actor_id is null then raise exception 'PUBLICATION_ACTOR_REQUIRED'; end if;
  perform 1 from public.articles where id=p_article_id for update;
  if not found then raise exception 'ARTICLE_NOT_FOUND'; end if;
  select * into v_version from public.article_versions
  where id=p_version_id and article_id=p_article_id for update;
  if not found then raise exception 'ARTICLE_VERSION_NOT_FOUND'; end if;
  if v_version.workflow_status<>'approved' or v_version.approved_by is null or v_version.approved_at is null then
    raise exception 'VERSION_NOT_APPROVED';
  end if;
  if v_version.version_number<>(select max(version_number) from public.article_versions where article_id=p_article_id) then
    raise exception 'PUBLICATION_VERSION_NOT_LATEST';
  end if;
  if exists(select 1 from public.article_version_assets where article_version_id=p_version_id
    and rights_status not in('verified','permission_granted','public_domain')) then
    raise exception 'MEDIA_RIGHTS_NOT_APPROVED';
  end if;
  if exists(select 1 from public.article_version_media_links l join public.media_files m on m.id=l.media_file_id
    where l.article_version_id=p_version_id and m.rights_status not in('verified','permission_granted','public_domain')) then
    raise exception 'MEDIA_RIGHTS_NOT_APPROVED';
  end if;

  v_doc:=v_version.content_json;
  update public.articles set
    slug=coalesce(v_doc->>'slug',slug),title=coalesce(v_doc->>'title',title),
    summary=coalesce(v_doc->>'summary',summary),content_type=coalesce(v_doc->>'content_type',content_type),
    status='published',author_name=coalesce(v_doc->>'author_name',author_name),
    origin=coalesce(v_doc->>'origin',origin),specialty=coalesce(v_doc->>'specialty',specialty),
    featured=coalesce((v_doc->>'featured')::boolean,featured),
    ai_retrieval_enabled=coalesce((v_doc->>'ai_retrieval_enabled')::boolean,ai_retrieval_enabled),
    search_metadata=coalesce(v_doc->'search_metadata',search_metadata),
    editorial_metadata=coalesce(v_doc->'editorial_metadata',editorial_metadata),
    published_version_id=p_version_id,updated_at=now()
  where id=p_article_id;

  -- Mantener las asociaciones heredadas sincronizadas solo al publicar, nunca al guardar.
  delete from public.article_categories where article_id=p_article_id;
  insert into public.article_categories(article_id,category_id,is_primary)
  select p_article_id,category_id,is_primary from public.article_version_categories
  where article_version_id=p_version_id;

  delete from public.article_tags where article_id=p_article_id;
  insert into public.article_tags(article_id,tag_id)
  select p_article_id,tag_id from public.article_version_tags where article_version_id=p_version_id;

  delete from public.article_sources where article_id=p_article_id;
  insert into public.article_sources(article_id,title,source_type,source_url,author,published_date,metadata)
  select p_article_id,title,source_type,source_url,author,published_date,metadata
  from public.article_version_sources where article_version_id=p_version_id;

  delete from public.article_assets where article_id=p_article_id;
  insert into public.article_assets(
    article_id,bucket_id,storage_path,original_name,mime_type,size_bytes,alt_text,description,
    source_url,author,license,keywords,category,captured_at,metadata,rights_status
  )
  select p_article_id,bucket_id,storage_path,original_name,mime_type,size_bytes,alt_text,description,
    source_url,author,license,keywords,category,captured_at,
    metadata||jsonb_build_object('rights_status',rights_status),rights_status
  from public.article_version_assets where article_version_id=p_version_id
  on conflict(bucket_id,storage_path) do update set
    original_name=excluded.original_name,mime_type=excluded.mime_type,
    size_bytes=excluded.size_bytes,alt_text=excluded.alt_text,description=excluded.description,
    source_url=excluded.source_url,author=excluded.author,license=excluded.license,
    keywords=excluded.keywords,category=excluded.category,captured_at=excluded.captured_at,
    metadata=excluded.metadata,rights_status=excluded.rights_status
  where public.article_assets.article_id=excluded.article_id;

  delete from public.article_relations where article_id=p_article_id;
  insert into public.article_relations(article_id,related_article_id,relation_type)
  select p_article_id,related_article_id,relation_type
  from public.article_version_relations where article_version_id=p_version_id;

  delete from public.article_asset_links where article_id=p_article_id;
  insert into public.article_asset_links(
    article_id,media_file_id,section_key,sort_order,alt_text_override,caption,display_mode,metadata
  )
  select p_article_id,media_file_id,section_key,sort_order,alt_text_override,caption,display_mode,metadata
  from public.article_version_media_links where article_version_id=p_version_id;

  select count(*) into v_count from public.article_version_sources where article_version_id=p_version_id;
  insert into public.article_version_approval_events(article_id,article_version_id,actor_id,event_type,reason)
  values(p_article_id,p_version_id,p_actor_id,'published','Publicación de versión aprobada');

  return jsonb_build_object('article_id',p_article_id,'version_id',p_version_id,
    'published_version_id',p_version_id,'status','published','source_count',v_count);
end;
$function$;

drop function if exists public.search_published_chunks(text,integer);
create function public.search_published_chunks(p_query text,p_limit integer default 8)
returns table(
  chunk_id uuid,article_id uuid,version_id uuid,public_id text,slug text,title text,
  version integer,section text,content text,rank real,sources jsonb
)
language sql
stable
security invoker
set search_path=pg_catalog,public,extensions
as $function$
  with normalized_query as (
    select websearch_to_tsquery(
      'spanish'::regconfig,
      extensions.unaccent('extensions.unaccent'::regdictionary,coalesce(trim(p_query),''))
    ) as query
  )
  select c.id,a.id,v.id,a.public_id,a.slug,a.title,v.version_number,c.heading,c.content,
    ts_rank_cd(c.search_vector,q.query) as rank,
    coalesce(src.sources,'[]'::jsonb) as sources
  from public.content_chunks c
  join public.article_versions v on v.id=c.article_version_id
  join public.articles a on a.id=v.article_id
    and a.published_version_id=v.id and a.status='published'
  cross join normalized_query q
  left join lateral (
    select jsonb_agg(jsonb_build_object(
      'title',s.title,'source_type',s.source_type,'source_url',s.source_url,
      'author',s.author,'published_date',s.published_date
    ) order by s.created_at) as sources
    from public.article_version_sources s where s.article_version_id=v.id
  ) src on true
  where numnode(q.query)>0 and c.search_vector@@q.query
  order by ts_rank_cd(c.search_vector,q.query) desc,c.chunk_index asc
  limit greatest(1,least(coalesce(p_limit,8),8));
$function$;

revoke all on function public.search_published_chunks(text,integer) from public,anon,authenticated;
grant execute on function public.search_published_chunks(text,integer) to service_role;

notify pgrst, 'reload schema';

revoke all on function public.save_article_bundle(uuid,jsonb,jsonb) from public,anon,authenticated;
revoke all on function public.approve_article_version(uuid,uuid,uuid,text) from public,anon,authenticated;
revoke all on function public.reject_article_version(uuid,uuid,uuid,text) from public,anon,authenticated;
revoke all on function public.publish_article_version(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.save_article_bundle(uuid,jsonb,jsonb) to service_role;
grant execute on function public.approve_article_version(uuid,uuid,uuid,text) to service_role;
grant execute on function public.reject_article_version(uuid,uuid,uuid,text) to service_role;
grant execute on function public.publish_article_version(uuid,uuid,uuid) to service_role;
