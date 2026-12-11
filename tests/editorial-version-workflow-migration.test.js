"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const migrationPath = path.join(
  __dirname,
  "../supabase/migrations/20261211120000_editorial_version_workflow_foundation.sql"
);
const sql = fs.readFileSync(migrationPath, "utf8").toLowerCase();

test("el esquema agrega estados de workflow sin declarar aprobadas versiones históricas", () => {
  assert.match(sql, /add column if not exists workflow_status text not null default 'draft'/);
  assert.match(sql, /'draft','review','approved','rejected','legacy_published'/);
  assert.match(sql, /set workflow_status = 'legacy_published'/);
  assert.doesNotMatch(sql, /set workflow_status\s*=\s*'approved'/);
  assert.match(sql, /approved_by uuid references auth\.users/);
  assert.match(sql, /approved_at timestamptz/);
});

test("cada tipo de asociación editorial dispone de una tabla vinculada a article_version_id", () => {
  for (const table of [
    "article_version_categories",
    "article_version_tags",
    "article_version_sources",
    "article_version_assets",
    "article_version_relations",
    "article_version_media_links"
  ]) {
    assert.match(sql, new RegExp("create table if not exists public\\." + table + " \\("));
    const start = sql.indexOf("create table if not exists public." + table);
    const end = sql.indexOf(");", start);
    assert.ok(start >= 0 && end > start, table + " debe tener una definición completa");
    assert.match(sql.slice(start, end), /article_version_id uuid not null references public\.article_versions\(id\)/);
  }
});

test("el backfill solo copia asociaciones a la versión que ya está publicada", () => {
  const backfill = sql.slice(sql.indexOf("-- backfill acotado:"));
  assert.equal((backfill.match(/where a\.status='published' and a\.published_version_id is not null/g) || []).length, 6);
  assert.match(backfill, /a\.published_version_id,ac\.category_id/);
  assert.match(backfill, /a\.published_version_id,s\.id/);
  assert.match(backfill, /a\.published_version_id,l\.media_file_id/);
});

test("la migración protege las tablas nuevas y no modifica la biblioteca compartida ni la galería", () => {
  assert.match(sql, /alter table public\.article_version_media_links enable row level security/);
  assert.match(sql, /revoke all on public\.article_version_approval_events/);
  assert.match(sql, /to service_role/);
  assert.doesNotMatch(sql, /alter table public\.media_files/);
  assert.doesNotMatch(sql, /alter table public\.gallery_items/);
  assert.doesNotMatch(sql, /delete from public\.(media_files|gallery_items)/);
  assert.doesNotMatch(sql, /truncate\s+(table\s+)?public\.(media_files|gallery_items)/);
  assert.doesNotMatch(sql, /drop table\s+(if exists\s+)?public\.(media_files|gallery_items)/);
});
