"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createPersistingResearchProvider,
  buildPartialResearchReport,
  buildCompletedPublicHtml
} = require("../api/research-public");

function source(overrides = {}) {
  return {
    id: 1,
    title: "Manual técnico de estructuras",
    url: "https://example.org/estructuras",
    publishedDate: "2026-11-01",
    score: 0.92,
    excerpt: "Extracto que describe el elemento estructural y su función.",
    extractedContent: "Contenido extraído que amplía la descripción técnica.",
    evidenceText: "Contenido extraído que amplía la descripción técnica.",
    evidenceOrigin: "tavily_extract",
    images: [{ url: "https://cdn.example.org/trabe-estructural.jpg", description: "Diagrama de una trabe estructural de concreto" }],
    ...overrides
  };
}

function completedResult() {
  return {
    status: "completed",
    provider: "tavily+gemini",
    answerProvider: "gemini",
    model: "gemini-test",
    query: "¿Qué es una trabe?",
    internalReport: "INFORME INTERNO CONFIDENCIAL: análisis completo de fuentes [1].",
    visitorAnswer: "Una trabe es un elemento estructural que transmite cargas hacia sus apoyos [1].",
    expandedAnswer: "En una estructura, la trabe recibe cargas y las conduce hacia columnas u otros apoyos [1].",
    sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la función estructural de una trabe." }],
    claimEvidence: [
      { section: "internalReport", claim: "análisis completo de fuentes [1].", assessment: "supported", sourceIds: [1] },
      { section: "visitorAnswer", claim: "Una trabe es un elemento estructural que transmite cargas hacia sus apoyos [1].", assessment: "supported", sourceIds: [1] },
      { section: "expandedAnswer", claim: "En una estructura, la trabe recibe cargas y las conduce hacia columnas u otros apoyos [1].", assessment: "supported", sourceIds: [1] }
    ],
    claimEvidenceMethod: "model_self_assessment_not_independent_verification",
    sources: [source()],
    providerAttempts: [{ provider: "gemini", model: "gemini-test", code: "PROVIDER_COMPLETED" }],
    searchRequestId: "tavily-request-1",
    searchQueries: ["trabe estructura"],
    searchUsage: { credits: 1 }
  };
}

test("guarda las tres piezas, las evidencias y las fuentes de una síntesis completa", async () => {
  let document;
  const provider = createPersistingResearchProvider(
    { async research() { return completedResult(); } },
    { async save(input) {
      document = input.document;
      return { saved: { article_id: "article-1", public_id: "public-1", version_number: 1 }, chunk_count: 2 };
    } },
    {
      now: () => new Date("2026-11-25T12:00:00.000Z"),
      verifier: { async verify() { return { passed: true, provider: "groq", model: "groq-verifier-test", method: "independent_semantic_evidence_check", claims: [] }; } }
    }
  );

  const result = await provider.research({ query: "¿Qué es una trabe?" });

  assert.equal(result.persistence, "saved_for_review");
  assert.equal(result.mediaCandidates.length, 1);
  assert.equal(result.mediaCandidates[0].media_type, "image");
  assert.equal(result.mediaCandidates[0].review_status, "pending_editorial_review");
  assert.equal(document.status, "review");
  assert.equal(document.ai_retrieval_enabled, true);
  assert.equal(document.visitorAnswer, completedResult().visitorAnswer);
  assert.equal(document.expandedAnswer, completedResult().expandedAnswer);
  assert.match(document.content_html, /Respuesta inicial/);
  assert.match(document.content_html, /Explicación ampliada/);
  assert.equal(document.content_html.includes("INFORME INTERNO CONFIDENCIAL"), false);
  assert.equal(document._research_private.internal_report, completedResult().internalReport);
  assert.match(document._research_private.internal_report_html, /INFORME INTERNO CONFIDENCIAL/);
  assert.equal(document._research_private.claim_evidence.length, 3);
  assert.equal(document._research_private.source_relevance[0].classification, "direct");
  assert.equal(document._research_private.sources_snapshot[0].relevance_classification, "direct");
  assert.equal(document._research_private.verification.passed, true);
  assert.equal(document._research_private.verification.provider, "groq");
  assert.equal(document._research_private.sources_snapshot[0].evidence_origin, "tavily_extract");
  assert.equal(document._research_private.research_metadata.media_candidates.length, 1);
  assert.equal(document._research_private.research_metadata.media_candidates[0].media_type, "image");
  assert.equal(document._research_private.research_metadata.media_candidates[0].rights_status, "unverified");
  assert.equal(document.sources[0].metadata.extracted_content, "Contenido extraído que amplía la descripción técnica.");
  assert.equal(document.editorial_metadata.synthesis_completed, true);
  assert.equal(Object.hasOwn(document.editorial_metadata, "claim_evidence_index"), false);
});



test("excluye fuentes irrelevantes de las referencias públicas y las conserva en el expediente privado", async () => {
  let document;
  const resultData = completedResult();
  resultData.sources = [
    source(),
    source({
      id: 2,
      title: "Peralta: biografía personal",
      url: "https://example.net/peralta",
      excerpt: "Contenido biográfico sin relación con ingeniería estructural.",
      extractedContent: "Información sobre una persona cuyo apellido coincide parcialmente con el término consultado.",
      evidenceText: "Información biográfica sin relación con la consulta técnica.",
      images: [{ url: "https://cdn.example.net/trabe-irrelevante.jpg", description: "Imagen de una persona sin relación con el elemento estructural." }]
    })
  ];
  resultData.sourceRelevance = [
    { sourceId: 1, classification: "direct", reason: "La fuente explica directamente la función estructural de una trabe." },
    { sourceId: 2, classification: "irrelevant", reason: "La página trata de una persona y no del concepto técnico consultado." }
  ];
  const provider = createPersistingResearchProvider(
    { async research() { return resultData; } },
    { async save(input) {
      document = input.document;
      return { saved: { article_id: "article-relevance", public_id: "public-relevance", version_number: 1 }, chunk_count: 1 };
    } },
    { verifier: { async verify() {
      return { passed: true, provider: "groq", model: "groq-verifier-test", method: "independent_semantic_evidence_check", claims: [] };
    } } }
  );

  await provider.research({ query: "¿Qué es una trabe?" });
  assert.equal(document.sources.length, 1);
  assert.equal(document.sources[0].source_url, "https://example.org/estructuras");
  assert.equal(document._research_private.sources_snapshot.length, 2);
  assert.equal(document._research_private.sources_snapshot[1].relevance_classification, "irrelevant");
  assert.equal(document._research_private.sources_snapshot[1].images.length, 1);
  assert.equal(document._research_private.sources_snapshot[1].images[0].url, "https://cdn.example.net/trabe-irrelevante.jpg");
  assert.equal(document._research_private.research_metadata.media_candidates.length, 1);
  assert.equal(document._research_private.research_metadata.media_candidates[0].source_url, "https://example.org/estructuras");
  assert.equal(document._research_private.source_relevance.length, 2);
  assert.equal(document.editorial_metadata.recovered_source_count, 2);
  assert.equal(document.editorial_metadata.directly_relevant_source_count, 1);
});

test("bloquea recuperación y multimedia si la clasificación de fuentes falta o es inválida", async () => {
  const cases = [
    { name: "ausente", code: "SOURCE_RELEVANCE_NOT_ARRAY", configure(result) { delete result.sourceRelevance; } },
    { name: "vacía", code: "SOURCE_RELEVANCE_COVERAGE_MISMATCH", configure(result) { result.sourceRelevance = []; } },
    { name: "incompleta", code: "SOURCE_RELEVANCE_COVERAGE_MISMATCH", configure(result) { result.sourceRelevance = [completedResult().sourceRelevance[0]]; } },
    { name: "identificador ajeno", code: "SOURCE_RELEVANCE_SOURCE_ID_MISMATCH", configure(result) {
      result.sourceRelevance = [
        { sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." },
        { sourceId: 3, classification: "irrelevant", reason: "La fuente no aborda la consulta técnica." }
      ];
    } },
    { name: "identificador duplicado", code: "SOURCE_RELEVANCE_DUPLICATE_SOURCE_ID", configure(result) {
      result.sourceRelevance = [
        { sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." },
        { sourceId: 1, classification: "irrelevant", reason: "La fuente no aborda la consulta técnica." }
      ];
    } },
    { name: "sin fuente directa", code: "NO_DIRECTLY_RELEVANT_SOURCE", configure(result) {
      result.sourceRelevance = [
        { sourceId: 1, classification: "related_insufficient", reason: "La fuente solo aporta contexto relacionado." },
        { sourceId: 2, classification: "irrelevant", reason: "La fuente no aborda la consulta técnica." }
      ];
    } }
  ];

  for (const scenario of cases) {
    const resultData = completedResult();
    resultData.sources = [
      source(),
      source({
        id: 2,
        title: "Documento complementario",
        url: "https://example.net/complementario",
        excerpt: "Contenido complementario para comprobar cobertura.",
        extractedContent: "Contenido complementario para comprobar cobertura.",
        evidenceText: "Contenido complementario para comprobar cobertura.",
        images: [{ url: "https://cdn.example.net/complementario.jpg", description: "Imagen complementaria sin clasificación confiable." }]
      })
    ];
    scenario.configure(resultData);
    let document;
    const provider = createPersistingResearchProvider(
      { async research() { return resultData; } },
      { async save(input) {
        document = input.document;
        return { saved: { article_id: "article-relevance-invalid", public_id: "public-relevance-invalid", version_number: 1 }, chunk_count: 1 };
      } },
      { verifier: { async verify() {
        return { passed: true, provider: "groq", model: "groq-verifier-test", method: "independent_semantic_evidence_check", claims: [] };
      } } }
    );

    const result = await provider.research({ query: "¿Qué es una trabe?" });

    assert.equal(result.status, "sources_only", scenario.name);
    assert.equal(result.persistence, "saved_partial_for_review", scenario.name);
    assert.equal(document.ai_retrieval_enabled, false, scenario.name);
    assert.equal(Object.hasOwn(document, "visitorAnswer"), false, scenario.name);
    assert.equal(Object.hasOwn(document, "expandedAnswer"), false, scenario.name);
    assert.equal(document.sources.length, 2, scenario.name);
    assert.equal(document._research_private.sources_snapshot.length, 2, scenario.name);
    assert.equal(document._research_private.visitor_answer, completedResult().visitorAnswer, scenario.name);
    assert.equal(
      document._research_private.source_relevance_validation.valid,
      scenario.code === "NO_DIRECTLY_RELEVANT_SOURCE",
      scenario.name
    );
    assert.equal(document._research_private.source_relevance_validation.has_direct_source, false, scenario.name);
    assert.equal(document._research_private.source_relevance_validation.code, scenario.code, scenario.name);
    assert.equal(document._research_private.research_metadata.media_candidates.length, 0, scenario.name);
    assert.equal(document.editorial_metadata.media_candidate_count, 0, scenario.name);
    assert.equal(
      document.editorial_metadata.review_reason,
      scenario.code === "NO_DIRECTLY_RELEVANT_SOURCE" ? "NO_DIRECTLY_RELEVANT_SOURCE" : "SOURCE_RELEVANCE_INVALID",
      scenario.name
    );
    assert.match(document.content_html, /clasificación|pertinente/i, scenario.name);
  }
});

test("explica que la evidencia fue irrelevante y no que falló la síntesis", () => {
  const report = buildPartialResearchReport({
    query: "¿Quién es Peralta?",
    fallbackReason: "no_relevant_research_source",
    sources: [source()],
    providerAttempts: [{ provider: "gemini", code: "NO_RELEVANT_RESEARCH_SOURCE" }]
  });
  assert.match(report, /ninguna resultó directamente pertinente/);
});

test("publica solo las afirmaciones respaldadas y conserva la síntesis íntegra en el expediente privado", async () => {
  let document;
  const original = completedResult();
  const provider = createPersistingResearchProvider(
    { async research() { return original; } },
    { async save(input) {
      document = input.document;
      return { saved: { article_id: "article-partial", public_id: "public-partial", version_number: 1 }, chunk_count: 1 };
    } },
    {
      verifier: { async verify() {
        return {
          passed: true,
          partial: true,
          code: "VERIFIER_PARTIAL_SUPPORT",
          provider: "groq",
          model: "groq-verifier-test",
          method: "independent_semantic_evidence_check",
          supportedCount: 1,
          partialCount: 1,
          unsupportedCount: 1,
          visitorAnswer: "Una trabe es un elemento estructural que transmite cargas hacia sus apoyos [1].",
          expandedAnswer: ""
        };
      } }
    }
  );

  const result = await provider.research({ query: original.query });

  assert.equal(result.status, "completed");
  assert.equal(result.verification.partial, true);
  assert.equal(result.visitorAnswer, "Una trabe es un elemento estructural que transmite cargas hacia sus apoyos [1].");
  assert.equal(result.expandedAnswer, "");
  assert.equal(document.ai_retrieval_enabled, true);
  assert.equal(document.visitorAnswer, result.visitorAnswer);
  assert.equal(document.expandedAnswer, "");
  assert.match(document.content_html, /Nota de verificación/);
  assert.match(document.content_html, /únicamente las afirmaciones con respaldo suficiente/);
  assert.equal(document._research_private.visitor_answer, original.visitorAnswer);
  assert.equal(document._research_private.expanded_answer, original.expandedAnswer);
  assert.equal(document._research_private.verification.partial, true);
});

test("bloquea una respuesta del verificador que elimina la definición inicial", async () => {
  let document;
  const original = completedResult();
  const provider = createPersistingResearchProvider(
    { async research() { return original; } },
    { async save(input) {
      document = input.document;
      return { saved: { article_id: "article-definition-rewrite", public_id: "public-definition-rewrite", version_number: 1 }, chunk_count: 1 };
    } },
    {
      verifier: { async verify() {
        return {
          passed: true,
          provider: "groq",
          model: "groq-verifier-test",
          method: "independent_semantic_evidence_check",
          visitorAnswer: "Sirve para transmitir cargas hacia los apoyos [1].",
          expandedAnswer: original.expandedAnswer
        };
      } }
    }
  );

  const result = await provider.research({ query: "¿Qué es una trabe?" });

  assert.equal(result.status, "verification_failed");
  assert.equal(result.verification.passed, false);
  assert.equal(result.verification.code, "DEFINITION_QUESTION_WITHOUT_DEFINITION_OPENING");
  assert.equal(result.persistence, "saved_partial_for_review");
  assert.equal(document.ai_retrieval_enabled, false);
  assert.equal(Object.hasOwn(document, "visitorAnswer"), false);
  assert.equal(Object.hasOwn(document, "expandedAnswer"), false);
  assert.match(document.content_html, /no superó la verificación independiente/);
});

test("una síntesis sin verificación independiente se conserva solo en el expediente privado", async () => {
  let document;
  const provider = createPersistingResearchProvider(
    { async research() { return completedResult(); } },
    { async save(input) {
      document = input.document;
      return { saved: { article_id: "article-unverified", public_id: "public-unverified", version_number: 1 }, chunk_count: 1 };
    } },
    { verifier: { async verify() { return { passed: false, code: "VERIFIER_UNSUPPORTED_CLAIM", provider: "groq", model: "groq-test", claims: [] }; } } }
  );

  const result = await provider.research({ query: "¿Qué es una trabe?" });

  assert.equal(result.status, "verification_failed");
  assert.equal(result.verification.passed, false);
  assert.equal(result.persistence, "saved_partial_for_review");
  assert.equal(document.ai_retrieval_enabled, false);
  assert.equal(Object.hasOwn(document, "visitorAnswer"), false);
  assert.equal(Object.hasOwn(document, "expandedAnswer"), false);
  assert.equal(document.editorial_metadata.synthesis_completed, true);
  assert.equal(document.editorial_metadata.independent_verification_passed, false);
  assert.equal(document.editorial_metadata.research_status, "verification_failed");
  assert.equal(document._research_private.research_status, "verification_failed");
  assert.equal(document._research_private.visitor_answer, completedResult().visitorAnswer);
  assert.equal(document._research_private.expanded_answer, completedResult().expandedAnswer);
  assert.equal(document._research_private.internal_report, completedResult().internalReport);
  assert.equal(document._research_private.verification.passed, false);
  assert.match(document.content_html, /no superó la verificación independiente/);
});


test("rechaza una verificación que declara el mismo proveedor que redactó la respuesta", async () => {
  let document;
  const provider = createPersistingResearchProvider(
    { async research() { return completedResult(); } },
    { async save(input) {
      document = input.document;
      return { saved: { article_id: "article-same-provider", public_id: "public-same-provider", version_number: 1 }, chunk_count: 1 };
    } },
    { verifier: { async verify() {
      return {
        passed: true,
        provider: "gemini",
        model: "gemini-test",
        method: "independent_semantic_evidence_check",
        claims: []
      };
    } } }
  );

  const result = await provider.research({ query: "¿Qué es una trabe?" });

  assert.equal(result.status, "verification_failed");
  assert.equal(result.verification.passed, false);
  assert.equal(result.verification.code, "VERIFIER_NOT_INDEPENDENT");
  assert.equal(document.ai_retrieval_enabled, false);
  assert.equal(Object.hasOwn(document, "visitorAnswer"), false);
});

test("conserva las fuentes y los intentos cuando todos los proveedores de síntesis fallan", async () => {
  let document;
  const partial = {
    status: "sources_only",
    provider: "tavily",
    query: "¿Qué es una trabe?",
    visitorAnswer: "Tavily encontró fuentes, pero no se pudo elaborar una síntesis.",
    expandedAnswer: "Los resultados externos no constituyen una respuesta validada.",
    sources: [source()],
    providerAttempts: [
      { provider: "gemini", model: "gemini-test", code: "PROVIDER_RATE_LIMITED" },
      { provider: "groq", model: "groq-test", code: "PROVIDER_TIMEOUT" },
      { provider: "cloudflare-workers-ai", model: "cf-test", code: "PROVIDER_UPSTREAM_ERROR" }
    ],
    fallbackReason: "all_ai_providers_unavailable"
  };
  const provider = createPersistingResearchProvider(
    { async research() { return partial; } },
    { async save(input) {
      document = input.document;
      return { saved: { article_id: "article-2", public_id: "public-2", version_number: 1 }, chunk_count: 1 };
    } }
  );

  const result = await provider.research({ query: partial.query });

  assert.equal(result.persistence, "saved_partial_for_review");
  assert.equal(document.status, "review");
  assert.equal(document.ai_retrieval_enabled, false);
  assert.equal(Object.hasOwn(document, "visitorAnswer"), false);
  assert.equal(Object.hasOwn(document, "expandedAnswer"), false);
  assert.equal(document._research_private.research_status, "sources_only");
  assert.match(document._research_private.internal_report, /Expediente parcial de investigación/);
  assert.match(document._research_private.internal_report, /Manual técnico de estructuras/);
  assert.equal(document._research_private.provider_attempts.length, 3);
  assert.equal(document.sources.length, 1);
  assert.match(document.content_html, /no pudo completarse/);
});

test("no presenta una síntesis como guardada cuando falla la persistencia", async () => {
  const provider = createPersistingResearchProvider(
    { async research() { return completedResult(); } },
    { async save() { throw Object.assign(new Error("private database detail"), { code: "PERSISTENCE_FAILED" }); } }
  );

  const result = await provider.research({ query: "¿Qué es una trabe?" });
  assert.equal(result.persistence, "failed");
  assert.equal(result.persistenceMessage.includes("private database detail"), false);
});

test("el expediente parcial incluye extractos y códigos de fallo sin detalles privados", () => {
  const report = buildPartialResearchReport({
    query: "Consulta técnica",
    sources: [source()],
    providerAttempts: [{ provider: "gemini", code: "PROVIDER_TIMEOUT", subcode: "REQUEST_TIMEOUT" }]
  });
  assert.match(report, /Extracto: Extracto que describe/);
  assert.match(report, /PROVIDER_TIMEOUT \/ REQUEST_TIMEOUT/);
  assert.equal(report.includes("API_KEY"), false);
});

test("la página editorial de una síntesis completa separa respuesta inicial y ampliada", () => {
  const html = buildCompletedPublicHtml(completedResult());
  assert.match(html, /Respuesta inicial/);
  assert.match(html, /Explicación ampliada/);
  assert.equal(html.includes("INFORME INTERNO CONFIDENCIAL"), false);
});


test("registra el resultado y los intentos del verificador sin exponer afirmaciones ni citas", async () => {
  const entries = [];
  let savedDocument;
  const originalInfo = console.info;
  console.info = (...args) => entries.push(args);
  try {
    const provider = createPersistingResearchProvider(
      { async research() { return completedResult(); } },
      { async save(input) {
        savedDocument = input.document;
        return { saved: { article_id: "article-log", public_id: "public-log", version_number: 1 }, chunk_count: 1 };
      } },
      {
        verifier: {
          async verify() {
            return {
              passed: false,
              code: "VERIFIER_ALL_PROVIDERS_FAILED",
              provider: null,
              model: null,
              method: "independent_semantic_evidence_check",
              attempts: [
                { provider: "gemini", model: "gemini-test", code: "PROVIDER_TIMEOUT" },
                { provider: "cloudflare-workers-ai", model: "cf-test", code: "PROVIDER_UPSTREAM_ERROR" }
              ],
              claims: [{ claim: "TEXTO PRIVADO QUE NO DEBE APARECER", quote: "CITA PRIVADA" }]
            };
          }
        }
      }
    );

    const result = await provider.research({ query: "Consulta de diagnóstico" });
    assert.equal(result.status, "verification_failed");
  } finally {
    console.info = originalInfo;
  }

  const entry = entries.find(([label]) => label === "[research:verification] completed");
  assert.ok(entry);
  assert.equal(entry[1].passed, false);
  assert.equal(entry[1].code, "VERIFIER_ALL_PROVIDERS_FAILED");
  assert.equal(savedDocument._research_private.research_metadata.verification_code, "VERIFIER_ALL_PROVIDERS_FAILED");
  assert.equal(savedDocument._research_private.research_metadata.verification_attempts.length, 2);
  assert.equal(savedDocument.editorial_metadata.synthesis_completed, true);
  assert.equal(savedDocument.editorial_metadata.independent_verification_passed, false);
  assert.deepEqual(savedDocument._research_private.research_metadata.verification_attempts.map((attempt) => attempt.provider), [
    "gemini",
    "cloudflare-workers-ai"
  ]);
  assert.deepEqual(entry[1].attempts.map((attempt) => attempt.code), [
    "PROVIDER_TIMEOUT",
    "PROVIDER_UPSTREAM_ERROR"
  ]);
  assert.equal(JSON.stringify(entry).includes("TEXTO PRIVADO"), false);
  assert.equal(JSON.stringify(entry).includes("CITA PRIVADA"), false);
});

test("registra el error de persistencia con secretos y URL redactados", async () => {
  const entries = [];
  const originalError = console.error;
  console.error = (...args) => entries.push(args);
  try {
    const provider = createPersistingResearchProvider(
      { async research() { return completedResult(); } },
      {
        async save() {
          throw Object.assign(
            new Error("Request failed https://db.example.org/rest/v1/save Bearer abc123 api_key=secret-value"),
            { code: "PERSISTENCE_FAILED" }
          );
        }
      },
      {
        verifier: {
          async verify() {
            return {
              passed: false,
              code: "VERIFIER_UNSUPPORTED_CLAIM",
              provider: "groq",
              model: "groq-verifier-test",
              method: "independent_semantic_evidence_check",
              claims: []
            };
          }
        }
      }
    );

    await provider.research({ query: "Consulta de diagnóstico" });
  } finally {
    console.error = originalError;
  }

  const entry = entries.find(([label]) => label === "[research:persistence] save_failed");
  assert.ok(entry);
  assert.equal(entry[1].code, "PERSISTENCE_FAILED");
  assert.match(entry[1].message, /\[url\]/);
  assert.match(entry[1].message, /Bearer \[redacted\]/);
  assert.match(entry[1].message, /api_key=\[redacted\]/);
  assert.equal(entry[1].message.includes("abc123"), false);
  assert.equal(entry[1].message.includes("secret-value"), false);
});


test("explica que la verificación quedó pendiente cuando los verificadores no respondieron", async () => {
  let document;
  const provider = createPersistingResearchProvider(
    { async research() { return completedResult(); } },
    { async save(input) {
      document = input.document;
      return { saved: { article_id: "article-verifier-unavailable", public_id: "public-verifier-unavailable", version_number: 1 }, chunk_count: 1 };
    } },
    { verifier: { async verify() {
      return { passed: false, code: "VERIFIER_ALL_PROVIDERS_FAILED", provider: null, model: null, claims: [] };
    } } }
  );
  const result = await provider.research({ query: "¿Qué es un peralte?" });
  assert.equal(result.status, "verification_failed");
  assert.match(document.content_html, /no fue posible completar la verificación independiente/i);
  assert.match(document.summary, /no fue posible completar la verificación independiente/i);
  assert.equal(document.ai_retrieval_enabled, false);
});
