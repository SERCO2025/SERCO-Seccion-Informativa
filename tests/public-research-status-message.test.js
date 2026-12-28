"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("la interfaz precarga la pregunta desde el parámetro URL pregunta sin ejecutarla automáticamente", () => {
  const source = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
  assert.match(source, /new URLSearchParams\(window\.location\.search\)\.get\("pregunta"\)/);
  assert.match(source, /normalizedInitialQuestion\.length>=3\)input\.value=normalizedInitialQuestion/);
  assert.doesNotMatch(source, /initialQuestion[\s\S]{0,300}form\.requestSubmit\(/);
});

test("la interfaz informa que los resultados sources_only se guardan como expediente privado cuando la persistencia fue exitosa", () => {
  const source = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
  assert.match(source, /result\.persistence==="saved_partial_for_review"/);
  assert.match(source, /el expediente parcial quedó guardado de forma privada para revisión editorial/);
  assert.doesNotMatch(source, /no se guardaron como documento editorial/);
});

test("la interfaz bloquea la presentación pública cuando la clasificación de pertinencia es inválida", () => {
  const source = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
  assert.match(source, /result\.fallbackReason==="source_relevance_invalid"/);
  assert.match(source, /invalidSourceRelevance\s*\?\(result\.message/);
  assert.match(source, /if\(noRelevantSources\|\|invalidSourceRelevance\|\|synthesisUnavailable\|\|sources\.children\.length===0\)hide\(sourcesHeading\)/);
  assert.match(source, /La clasificación de pertinencia no fue válida\. No se mostraron fuentes ni respuesta/);
  assert.doesNotMatch(source, /invalidSourceRelevance[\s\S]{0,700}Se muestran las fuentes externas sin síntesis de IA/);
});

test("la interfaz distingue indisponibilidad de verificadores de un rechazo de verificación", () => {
  const source = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
  assert.match(source, /verificationUnavailable=resultStatus==="verification_failed"/);
  assert.match(source, /result\.verification&&result\.verification\.code/);
  assert.ok(source.includes('/no fue posible completar la verificación independiente por indisponibilidad temporal/i.test(String(result.message||""))'));
  assert.match(source, /No fue posible completar la verificación independiente por indisponibilidad temporal de los verificadores/);
  assert.match(source, /La síntesis no superó la verificación independiente/);
});

test("la interfaz no muestra la explicación ampliada cuando la verificación independiente falla", () => {
  const source = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
  assert.match(source, /resultStatus==="verification_failed"\s*\?\(result\.message/);
  assert.match(source, /const hasVerifiedAnswer=resultStatus==="completed"&&\(verifiedVisitorAnswer\.length>0\|\|verifiedExpandedAnswer\.length>0\)/);
  assert.match(source, /report\.textContent=hasVerifiedAnswer\?\(verifiedVisitorAnswer\|\|verifiedExpandedAnswer\):/);
  assert.match(source, /const hasExpandedAnswer=hasVerifiedAnswer&&verifiedVisitorAnswer\.length>0&&verifiedExpandedAnswer\.length>0/);
  assert.match(source, /if\(hasExpandedAnswer\)show\(expandedAnswerToggle\);else hide\(expandedAnswerToggle\)/);
});
