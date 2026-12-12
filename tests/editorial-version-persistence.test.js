"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createArticlePersistence } = require("../src/services/editor/article-persistence");
const fs = require("node:fs");
const path = require("node:path");

const UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function response(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return payload; } };
}

function validDocument(overrides = {}) {
  return {
    title: "Procedimiento técnico de prueba",
    summary: "Resumen técnico suficientemente extenso para probar el guardado de una versión editorial.",
    content_html: "<h2>Alcance</h2><p>Contenido técnico de prueba con longitud suficiente para crear fragmentos de búsqueda versionados.</p>",
    content_text: "Contenido técnico de prueba con longitud suficiente para crear fragmentos de búsqueda versionados.",
    author_name: "SERCO",
    specialty: "Construcción",
    categories: ["Construcción"],
    sources: [{ title: "Referencia técnica", source_url: "https://example.org/referencia" }],
    status: "review",
    media_links: [{
      media_file_id: UUID,
      section_key: "procedimiento",
      sort_order: 0,
      alt_text_override: "Detalle de procedimiento",
      caption: "Recurso de referencia",
      display_mode: "inline"
    }],
    ...overrides
  };
}

test("el guardado envía asociaciones multimedia dentro de la única RPC transaccional", async () => {
  let request;
  const persistence = createArticlePersistence({
    url: "https://example.supabase.co",
    secretKey: "sb_secret_test",
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return response({ article_id: UUID, version_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", version_number: 2 });
    }
  });

  const result = await persistence.save({ articleId: UUID, document: validDocument(), userId: UUID });

  assert.equal(request.url, "https://example.supabase.co/rest/v1/rpc/save_article_bundle");
  assert.equal(request.body.p_document.media_links.length, 1);
  assert.equal(request.body.p_document.media_links[0].media_file_id, UUID);
  assert.equal(request.body.p_document.status, "review");
  assert.equal(result.saved.version_number, 2);
});

test("el guardado rechaza publicación directa y no llama a Supabase", async () => {
  let calls = 0;
  const persistence = createArticlePersistence({
    url: "https://example.supabase.co",
    secretKey: "sb_secret_test",
    fetchImpl: async () => { calls += 1; return response({}); }
  });

  await assert.rejects(
    () => persistence.save({ document: validDocument({ status: "published" }) }),
    /aprobación y publicación son acciones separadas/
  );
  assert.equal(calls, 0);
});

test("la migración guarda fuentes y recursos por versión y conserva el snapshot público al guardar revisión", () => {
  const migration = fs.readFileSync(path.join(
    __dirname,
    "../supabase/migrations/20261212032945_atomic_editorial_version_persistence_and_publication.sql"
  ), "utf8").toLowerCase();

  assert.match(migration, /insert into public\.article_version_sources/);
  assert.match(migration, /insert into public\.article_version_media_links/);
  assert.match(migration, /source_url,author,license,keywords,category,captured_at,metadata,rights_status/);
  assert.match(migration, /metadata\|\|jsonb_build_object\('rights_status',rights_status\),rights_status/);
  assert.match(migration, /metadata=excluded\.metadata,rights_status=excluded\.rights_status/);
  assert.match(migration, /al menos una palabra clave/);
  assert.match(migration, /published_version_id is null/);
  assert.match(migration, /workflow_status='approved'/);
  assert.match(migration, /create or replace function public\.reject_article_version/);
  assert.match(migration, /workflow_status='rejected'/);
  assert.match(migration, /event_type in \('approved','rejected','approval_revoked','published'\)/);
  assert.match(migration, /version_not_approved/);
  assert.match(migration, /a\.published_version_id=v\.id and a\.status='published'/);
  assert.match(migration, /s\.article_version_id=v\.id/);
  assert.doesNotMatch(migration, /delete from public\.article_sources where article_id=v_article_id/);
  assert.doesNotMatch(migration, /delete from public\.article_asset_links where article_id=v_article_id/);
});
