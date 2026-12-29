"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createGeminiResearchProvider,
  validateResearchRequest,
  collectOutputText,
  buildContextualSearchQuery,
  selectUsableResearchResults,
  getResearchSourceQuality,
  validateClaimEvidence,
  diagnoseSourceRelevance
} = require("../src/services/research/gemini-research-provider");

test("valida longitud y caracteres de la consulta", () => {
  assert.equal(validateResearchRequest({ query: "  ¿Qué es una zapata?  " }), "¿Qué es una zapata?");
  assert.throws(() => validateResearchRequest({ query: "x" }), { code: "INVALID_RESEARCH_QUERY" });
  assert.throws(() => validateResearchRequest({ query: "abc\u0000def" }), { code: "INVALID_RESEARCH_QUERY" });
});

test("valida el índice editorial de afirmaciones y sus referencias de fuente", () => {
  assert.equal(validateClaimEvidence([{
    section: "visitorAnswer",
    claim: "El material cumple la especificación descrita.",
    assessment: "supported",
    sourceIds: [1, 2]
  }], 2), true);
  assert.equal(validateClaimEvidence([{
    section: "visitorAnswer",
    claim: "El material cumple la especificación descrita.",
    assessment: "supported",
    sourceIds: [3]
  }], 2), false);
  assert.equal(validateClaimEvidence([{
    section: "expandedAnswer",
    claim: "No existe evidencia suficiente para afirmarlo.",
    assessment: "unsupported",
    sourceIds: [1]
  }], 2), false);
  assert.equal(validateClaimEvidence(undefined, 2), false);
  assert.equal(validateClaimEvidence([], 2), true);
});

test("contextualiza deslinde en el marco técnico y jurídico mexicano sin alterar la consulta original", () => {
  const query = "¿Qué es un deslinde?";
  const contextual = buildContextualSearchQuery(query);
  assert.ok(contextual.startsWith(query));
  assert.match(contextual, /catastro/);
  assert.match(contextual, /México/);
});

test("trata varillas como una consulta técnica ambigua y distingue sectores", () => {
  const contextual = buildContextualSearchQuery("¿Para qué sirven las varillas?");
  assert.match(contextual, /geotecnia/);
  assert.match(contextual, /acero de refuerzo/);
  assert.match(contextual, /No presupongas una sola acepción/);
  assert.equal(buildContextualSearchQuery("¿Para qué sirven las varillas zahoríes?"), "¿Para qué sirven las varillas zahoríes?");
});

test("excluye fuentes centradas en zahoríes para una consulta genérica sobre varillas", () => {
  const selected = selectUsableResearchResults([
    {
      url: "https://example.org/zahori",
      title: "Varillas zahoríes para encontrar agua",
      content: "La radiestesia utiliza varillas para localizar agua subterránea.",
      score: 0.99
    },
    {
      url: "https://example.org/suelos",
      title: "Estudio geotécnico y exploración de suelos",
      content: "La exploración geotécnica caracteriza el terreno mediante sondeos y ensayos.",
      score: 0.8
    }
  ], "¿Para qué sirven las varillas?");
  assert.equal(selected.length, 1);
  assert.equal(selected[0].url, "https://example.org/suelos");
});

test("conserva la búsqueda de radiestesia cuando la pregunta expresa que busca agua", () => {
  const query = "¿Sirven las varillas para buscar agua?";
  assert.equal(buildContextualSearchQuery(query), query);
  const selected = selectUsableResearchResults([
    {
      url: "https://example.org/zahori",
      title: "Varillas para encontrar agua",
      content: "La radiestesia utiliza varillas para localizar agua subterránea.",
      score: 0.99
    }
  ], query);
  assert.equal(selected.length, 1);
});

test("no excluye fuentes sobre zahoríes cuando la consulta los solicita expresamente", () => {
  const selected = selectUsableResearchResults([
    {
      url: "https://example.org/zahori",
      title: "Varillas zahoríes para encontrar agua",
      content: "La radiestesia utiliza varillas para localizar agua subterránea.",
      score: 0.99
    }
  ], "¿Qué son las varillas zahoríes?");
  assert.equal(selected.length, 1);
});

test("ordena fuentes por score, descarta fragmentos vacíos y deduplica URL", () => {
  const selected = selectUsableResearchResults([
    { url: "https://example.org/a", title: "Sin fragmento", content: "", score: 1 },
    { url: "https://example.org/b", title: "Fuente media", content: "Contenido disponible", score: 0.5 },
    { url: "https://example.org/b#seccion", title: "Duplicada", content: "Otro contenido", score: 0.9 },
    { url: "https://example.org/c", title: "Fuente alta", content: "Contenido relevante", score: 0.95 },
    { url: "https://example.org/d", title: "", content: "Sin título", score: 0.8 }
  ]);
  assert.equal(selected.length, 2);
  assert.equal(selected[0].title, "Fuente alta");
  assert.equal(selected[1].title, "Duplicada");
});

test("extrae texto de la respuesta Gemini", () => {
  assert.equal(collectOutputText({
    candidates: [{ content: { parts: [{ text: "Informe " }, { text: "documental." }] } }]
  }), "Informe \ndocumental.");
});


test("valida cobertura, categorías y suficiencia de la clasificación semántica", () => {
  const valid = [
    { sourceId: 1, classification: "direct", reason: "Explica directamente el concepto técnico consultado." },
    { sourceId: 2, classification: "related_insufficient", reason: "Aborda un tema cercano sin responder la pregunta." }
  ];
  assert.equal(diagnoseSourceRelevance(valid, 2), null);
  assert.equal(diagnoseSourceRelevance([valid[0]], 2), "SOURCE_RELEVANCE_COVERAGE_MISMATCH");
  assert.equal(diagnoseSourceRelevance([
    { sourceId: 1, classification: "irrelevant", reason: "Trata de un apellido y no del concepto técnico." }
  ], 1), "NO_DIRECTLY_RELEVANT_SOURCE");
});

test("no sintetiza ni cita fuentes cuando Gemini las clasifica como irrelevantes", async () => {
  const provider = createGeminiResearchProvider({
    apiKey: "test-gemini-key",
    searchProvider: {
      async search() {
        return {
          provider: "tavily",
          results: [{
            url: "https://example.org/trabe-apellido",
            title: "Trabe: origen de un apellido",
            content: "Información genealógica sobre el origen y distribución de un apellido."
          }]
        };
      }
    },
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return {
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  internalReport: "La evidencia recuperada no responde la consulta.",
                  visitorAnswer: "No se encontró evidencia pertinente.",
                  expandedAnswer: "La fuente disponible trata otro asunto.",
                  sourceRelevance: [{
                    sourceId: 1,
                    classification: "irrelevant",
                    reason: "La página trata de una persona y no del concepto técnico."
                  }],
                  claimEvidence: []
                })
              }]
            }
          }]
        };
      }
    })
  });

  const result = await provider.research({ query: "¿Qué significa Trabe?" });
  assert.equal(result.status, "sources_only");
  assert.equal(result.fallbackReason, "no_relevant_research_source");
  assert.equal(result.sourceRelevance[0].classification, "irrelevant");
  assert.match(result.visitorAnswer, /ninguna contiene evidencia directamente pertinente/);
});

test("busca primero con Tavily y entrega evidencia a Gemini para redactar", async () => {
  let geminiRequest;
  const searchProvider = {
    async search(input) {
      assert.deepEqual(input, { query: "Normativa de pavimentos en México" });
      return {
        provider: "tavily",
        query: input.query,
        results: [{
          url: "https://example.org/norma",
          title: "Documento técnico",
          content: "Fragmento recuperado de la fuente.",
          score: 0.95,
          publishedDate: "2026-01-01"
        }],
        resultCount: 1,
        usage: { credits: 1 },
        requestId: "tavily-123"
      };
    }
  };
  const provider = createGeminiResearchProvider({
    apiKey: "test-gemini-key",
    model: "test-model",
    searchProvider,
    fetchImpl: async (url, options) => {
      geminiRequest = { url, options, body: JSON.parse(options.body) };
      return {
        ok: true,
        async json() {
          return { candidates: [{ content: { parts: [{ text: JSON.stringify({ internalReport: "Expediente con referencia [1].", visitorAnswer: "Respuesta breve con referencia [1].", expandedAnswer: "Explicación ampliada con referencia [1].", sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }], claimEvidence: [{ section: "visitorAnswer", claim: "La afirmación está respaldada por la fuente consultada.", assessment: "supported", sourceIds: [1] }] }) }] } }] };
        }
      };
    }
  });

  const result = await provider.research({ query: "Normativa de pavimentos en México" });
  assert.equal(geminiRequest.url, "https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent");
  assert.equal(geminiRequest.options.headers["x-goog-api-key"], "test-gemini-key");
  assert.equal(geminiRequest.body.tools, undefined);
  assert.match(geminiRequest.body.system_instruction.parts[0].text, /referencias \[1\]/);
  assert.match(geminiRequest.body.system_instruction.parts[0].text, /No preguntes si desea que busques en Internet/);
  assert.match(geminiRequest.body.contents[0].parts[0].text, /Fragmento recuperado de la fuente/);
  assert.match(geminiRequest.body.contents[0].parts[0].text, /Puntuación de relevancia de Tavily/);
  assert.equal(result.provider, "tavily+gemini");
  assert.equal(result.searchProvider, "tavily");
  assert.equal(result.answerProvider, "gemini");
  assert.equal(result.internalReport, "Expediente con referencia [1].");
  assert.equal(result.visitorAnswer, "Respuesta breve con referencia [1].");
  assert.equal(result.expandedAnswer, "Explicación ampliada con referencia [1].");
  assert.equal(result.claimEvidence.length, 1);
  assert.equal(result.sourceRelevance[0].classification, "direct");
  assert.match(geminiRequest.body.system_instruction.parts[0].text, /sourceRelevance/);
  assert.deepEqual(result.claimEvidence[0].sourceIds, [1]);
  assert.equal(result.claimEvidenceMethod, "model_self_assessment_not_independent_verification");
  assert.equal(result.sources[0].id, 1);
  assert.equal(result.sources[0].url, "https://example.org/norma");
  assert.equal(result.searchUsage.credits, 1);
  assert.equal(result.searchSuggestionsHtml, null);
});

test("usa consulta enriquecida para Tavily y conserva la consulta original en el resultado", async () => {
  let tavilyQuery = "";
  const provider = createGeminiResearchProvider({
    apiKey: "test-gemini-key",
    searchProvider: {
      async search(input) {
        tavilyQuery = input.query;
        return { provider: "tavily", results: [{
          url: "https://example.org/deslinde",
          title: "Guía de deslinde",
          content: "Información técnica sobre topografía, catastro y límites de predios."
        }] };
      }
    },
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { candidates: [{ content: { parts: [{ text: JSON.stringify({
          internalReport: "Informe",
          sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }],
          visitorAnswer: "Respuesta",
          expandedAnswer: "Ampliación"
        }) }] } }] };
      }
    })
  });
  const result = await provider.research({ query: "¿Qué es un deslinde?" });
  assert.match(tavilyQuery, /topografía/);
  assert.equal(result.query, "¿Qué es un deslinde?");
  assert.equal(result.searchQueries[0], tavilyQuery);
});

test("no envía a Gemini resultados sin título o contenido", async () => {
  let geminiCalled = false;
  const provider = createGeminiResearchProvider({
    apiKey: "test-gemini-key",
    searchProvider: {
      async search() {
        return { provider: "tavily", results: [{ url: "https://example.org", title: "Fuente", content: "  " }] };
      }
    },
    fetchImpl: async () => { geminiCalled = true; throw new Error("No debe llamar"); }
  });
  await assert.rejects(
    provider.research({ query: "Investigación sin fragmento" }),
    { code: "NO_USABLE_SOURCE_CONTENT" }
  );
  assert.equal(geminiCalled, false);
});

test("reintenta una respuesta HTTP 503 de Gemini sin repetir Tavily", async () => {
  let searchCalls = 0;
  let geminiCalls = 0;
  const provider = createGeminiResearchProvider({
    apiKey: "test-gemini-key",
    searchProvider: {
      async search() {
        searchCalls += 1;
        return {
          provider: "tavily",
          results: [{ url: "https://example.org", title: "Fuente", content: "Texto" }],
          usage: { credits: 1 }
        };
      }
    },
    sleepImpl: async () => {},
    fetchImpl: async () => {
      geminiCalls += 1;
      if (geminiCalls === 1) return { ok: false, status: 503, statusText: "Unavailable", async json() { return { error: { message: "Temporalmente no disponible" } }; } };
      return {
        ok: true,
        async json() {
          return { candidates: [{ content: { parts: [{ text: JSON.stringify({
            internalReport: "Informe",
            sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }],
            visitorAnswer: "Respuesta",
            expandedAnswer: "Ampliación"
          }) }] } }] };
        }
      };
    }
  });

  const result = await provider.research({ query: "Investigación de prueba" });
  assert.equal(result.visitorAnswer, "Respuesta");
  assert.equal(searchCalls, 1);
  assert.equal(geminiCalls, 2);
});

test("limita Retry-After cuando la automatización necesita respetar un plazo corto", async () => {
  const delays = [];
  let geminiCalls = 0;
  const provider = createGeminiResearchProvider({
    apiKey: "test-gemini-key",
    searchProvider: {
      async search() {
        return { provider: "tavily", results: [{ url: "https://example.org", title: "Fuente", content: "Texto" }] };
      }
    },
    maxRetryDelayMs: 2000,
    sleepImpl: async (milliseconds) => { delays.push(milliseconds); },
    fetchImpl: async () => {
      geminiCalls += 1;
      if (geminiCalls === 1) {
        return {
          ok: false,
          status: 503,
          headers: { get: () => "10" },
          async json() { return { error: { message: "Temporalmente no disponible" } }; }
        };
      }
      return {
        ok: true,
        async json() {
          return { candidates: [{ content: { parts: [{ text: JSON.stringify({
            internalReport: "Informe",
            sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }],
            visitorAnswer: "Respuesta",
            expandedAnswer: "Ampliación"
          }) }] } }] };
        }
      };
    }
  });
  await provider.research({ query: "Investigación con plazo controlado" });
  assert.equal(geminiCalls, 2);
  assert.deepEqual(delays, [2000]);
});

test("reintenta un timeout de Gemini sin repetir la búsqueda Tavily", async () => {
  let searchCalls = 0;
  let geminiCalls = 0;
  const delays = [];
  const provider = createGeminiResearchProvider({
    apiKey: "test-gemini-key",
    searchProvider: {
      async search() {
        searchCalls += 1;
        return {
          provider: "tavily",
          results: [{ url: "https://example.org", title: "Fuente", content: "Texto" }],
          usage: { credits: 1 }
        };
      }
    },
    sleepImpl: async (milliseconds) => { delays.push(milliseconds); },
    fetchImpl: async () => {
      geminiCalls += 1;
      if (geminiCalls === 1) {
        const error = new Error("Tiempo agotado");
        error.name = "TimeoutError";
        throw error;
      }
      return {
        ok: true,
        async json() {
          return { candidates: [{ content: { parts: [{ text: JSON.stringify({
            internalReport: "Informe",
            sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }],
            visitorAnswer: "Respuesta",
            expandedAnswer: "Ampliación"
          }) }] } }] };
        }
      };
    }
  });

  const result = await provider.research({ query: "Investigación con timeout" });
  assert.equal(result.visitorAnswer, "Respuesta");
  assert.equal(searchCalls, 1);
  assert.equal(geminiCalls, 2);
  assert.deepEqual(delays, [1000]);
});

test("no realiza llamadas si falta la clave Gemini", async () => {
  let searchCalled = false;
  const provider = createGeminiResearchProvider({
    apiKey: "",
    searchProvider: { async search() { searchCalled = true; return { results: [] }; } },
    fetchImpl: async () => { throw new Error("No debe llamar"); }
  });
  await assert.rejects(provider.research({ query: "Investigación de prueba" }), { code: "RESEARCH_NOT_CONFIGURED" });
  assert.equal(searchCalled, false);
});

test("no realiza llamadas si Tavily no está configurado", async () => {
  const provider = createGeminiResearchProvider({
    apiKey: "test-gemini-key",
    searchProvider: null,
    fetchImpl: async () => { throw new Error("No debe llamar"); }
  });
  await assert.rejects(provider.research({ query: "Investigación de prueba" }), { code: "RESEARCH_NOT_CONFIGURED" });
});

test("rechaza una búsqueda sin resultados", async () => {
  const provider = createGeminiResearchProvider({
    apiKey: "test-gemini-key",
    searchProvider: { async search() { throw Object.assign(new Error("Sin resultados"), { code: "NO_SEARCH_RESULTS" }); } },
    fetchImpl: async () => { throw new Error("No debe llamar"); }
  });
  await assert.rejects(provider.research({ query: "Investigación de prueba" }), { code: "NO_SEARCH_RESULTS" });
});

test("entrega los resultados Tavily aunque Gemini responda HTTP 429", async () => {
  const provider = createGeminiResearchProvider({
    apiKey: "test-gemini-key",
    searchProvider: { async search() { return { provider: "tavily", results: [{ url: "https://example.org", title: "Fuente", content: "Extracto recuperado de la fuente", score: 0.9 }], usage: { credits: 1 } }; } },
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      async json() { return { error: { status: "RESOURCE_EXHAUSTED" } }; }
    })
  });
  const result = await provider.research({ query: "Investigación de prueba" });
  assert.equal(result.status, "sources_only");
  assert.equal(result.fallbackReason, "gemini_quota_exhausted");
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].excerpt, "Extracto recuperado de la fuente");
  assert.match(result.visitorAnswer, /búsqueda en Internet sí se realizó/);
  assert.equal(result.persistence, "sources_only_not_published");
});


test("rechaza referencias que no corresponden a ninguna fuente recuperada", async () => {
  const provider = createGeminiResearchProvider({
    apiKey: "test-gemini-key",
    searchProvider: {
      async search() {
        return {
          provider: "tavily",
          results: [{ url: "https://example.org", title: "Fuente", content: "Fragmento", score: 0.8 }]
        };
      }
    },
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { candidates: [{ content: { parts: [{ text: JSON.stringify({
          internalReport: "Informe con referencia [2].",
          sourceRelevance: [{ sourceId: 1, classification: "direct", reason: "La fuente aborda directamente la consulta técnica." }],
          visitorAnswer: "Respuesta breve.",
          expandedAnswer: "Ampliación."
        }) }] } }] };
      }
    })
  });
  const result = await provider.research({ query: "Investigación de prueba" });
  assert.equal(result.status, "sources_only");
  assert.equal(result.fallbackReason, "gemini_generation_unavailable");
  assert.equal(result.sources.length, 1);
  assert.match(result.visitorAnswer, /búsqueda en Internet sí se realizó/);
});


test("contextualiza trabes y vigas exclusivamente en construcción", () => {
  const contextual = buildContextualSearchQuery("¿Qué es una trabe?");
  assert.match(contextual, /ingeniería civil/);
  assert.match(contextual, /Descarta acepciones de publicidad/);
});

test("excluye resultados de publicidad y redes sociales de una consulta de construcción", () => {
  const selected = selectUsableResearchResults([
    {
      url: "https://www.tiktok.com/@ejemplo/video/123",
      title: "Qué es una trabe y cómo se arma en construcción",
      content: "Explicación de una trabe de concreto armado y su función estructural."
    },
    {
      url: "https://www.facebook.com/grupo/posts/123",
      title: "Qué es una trabe en una obra",
      content: "Publicación sobre elementos estructurales."
    },
    {
      url: "https://dcinl.com/que-es-un-trabe-en-publicidad",
      title: "Qué es un trabe en publicidad: significado y ejemplos",
      content: "Un banner o anuncio ubicado en una página web para captar atención."
    },
    {
      url: "https://www.cemix.com/trabe-de-concreto",
      title: "Trabe de concreto: qué es, tipos y para qué sirve",
      content: "En construcción, una trabe de concreto armado es un elemento estructural que transmite cargas hacia columnas y apoyos."
    },
    {
      url: "https://aceroscrea.com/blog/como-hacer-una-trabe-de-concreto-armado",
      title: "Trabe de concreto: cómo hacer el armado",
      content: "Procedimiento técnico de armado, acero de refuerzo, estribos y concreto para una trabe estructural."
    }
  ], "¿Qué es una trabe?");
  assert.deepEqual(selected.map((source) => source.url), [
    "https://www.cemix.com/trabe-de-concreto",
    "https://aceroscrea.com/blog/como-hacer-una-trabe-de-concreto-armado"
  ]);
});

test("prioriza fuentes institucionales y técnicas sobre fuentes generales aunque Tavily les asigne menor puntuación", () => {
  const selected = selectUsableResearchResults([
    {
      url: "https://blogspot.com/trabes",
      title: "Guía de trabes",
      content: "Información general de construcción y elementos estructurales.",
      score: 0.99
    },
    {
      url: "https://www.gob.mx/documentos/trabes",
      title: "Manual técnico de estructuras",
      content: "Documento institucional sobre elementos estructurales y cargas.",
      score: 0.55
    },
    {
      url: "https://www.cemix.com/trabe-de-concreto",
      title: "Trabe de concreto",
      content: "Información técnica de un fabricante de materiales.",
      score: 0.85
    }
  ], "¿Qué es una trabe?");
  assert.equal(selected[0].url, "https://www.gob.mx/documentos/trabes");
  assert.equal(selected[1].url, "https://www.cemix.com/trabe-de-concreto");
  assert.equal(selected[2].url, "https://blogspot.com/trabes");
  assert.equal(getResearchSourceQuality(selected[0]).category, "institutional_academic");
  assert.equal(getResearchSourceQuality(selected[1]).category, "specialized_industry");
  assert.equal(getResearchSourceQuality(selected[2]).category, "general_unverified");
});

test("distribuye las fuentes entre dominios y conserva prioridad por nivel de autoridad", () => {
  const selected = selectUsableResearchResults([
    { url: "https://a.gob.mx/1", title: "Institucional 1", content: "Contenido técnico", score: 0.99 },
    { url: "https://b.gob.mx/1", title: "Institucional 2", content: "Contenido técnico", score: 0.98 },
    { url: "https://c.gob.mx/1", title: "Institucional 3", content: "Contenido técnico", score: 0.97 },
    { url: "https://d.gob.mx/1", title: "Institucional 4", content: "Contenido técnico", score: 0.96 },
    { url: "https://www.astm.org/standard", title: "Norma técnica", content: "Contenido técnico", score: 0.95 },
    { url: "https://www.cemex.com/technical", title: "Industria especializada", content: "Contenido técnico", score: 0.94 }
  ]);
  assert.equal(selected.length, 6);
  assert.equal(selected[0].url, "https://a.gob.mx/1");
  assert.equal(selected[1].url, "https://b.gob.mx/1");
  assert.ok(selected.some((source) => source.url === "https://www.astm.org/standard"));
  assert.ok(selected.some((source) => source.url === "https://www.cemex.com/technical"));
});

test("limita a dos fuentes por dominio en la primera pasada y completa si faltan alternativas", () => {
  const sources = Array.from({ length: 8 }, (_, index) => ({
    url: "https://docs.example.com/" + index,
    title: "Documento " + index,
    content: "Contenido técnico " + index,
    score: 1 - index / 10
  }));
  const selected = selectUsableResearchResults(sources);
  assert.equal(selected.length, 8);
  assert.deepEqual(selected.map((source) => source.url), sources.map((source) => source.url));
});

test("agrupa subdominios de una misma entidad y no confunde instituciones distintas bajo edu.mx", () => {
  const selected = selectUsableResearchResults([
    { url: "https://www.unam.edu.mx/a", title: "UNAM A", content: "Contenido" , score: 0.99 },
    { url: "https://biblioteca.unam.edu.mx/b", title: "UNAM B", content: "Contenido", score: 0.98 },
    { url: "https://www.ipn.edu.mx/c", title: "IPN", content: "Contenido", score: 0.97 },
    { url: "https://www.uanl.edu.mx/d", title: "UANL", content: "Contenido", score: 0.96 }
  ]);
  assert.equal(selected.length, 4);
  assert.deepEqual(selected.map((source) => source.url), [
    "https://www.unam.edu.mx/a",
    "https://biblioteca.unam.edu.mx/b",
    "https://www.ipn.edu.mx/c",
    "https://www.uanl.edu.mx/d"
  ]);
});

test("normaliza www antes de clasificar dominios institucionales y normativos", () => {
  assert.equal(
    getResearchSourceQuality({ url: "https://www.gob.mx/documentos/estructuras" }).category,
    "institutional_academic"
  );
  assert.equal(
    getResearchSourceQuality({ url: "https://www.astm.org/standards" }).category,
    "technical_standards"
  );
  assert.equal(
    getResearchSourceQuality({ url: "https://www.sub.unam.mx/ingenieria" }).category,
    "institutional_academic"
  );
});

test("clasifica organismos técnicos y no confunde clasificación de dominio con verificación de contenido", () => {
  assert.equal(
    getResearchSourceQuality({ url: "https://www.astm.org/standards" }).category,
    "technical_standards"
  );
  assert.equal(
    getResearchSourceQuality({ url: "https://es.scribd.com/documento" }).category,
    "general_unverified"
  );
  assert.equal(
    getResearchSourceQuality({ url: "not-a-url" }).category,
    "unclassified"
  );
});

test("especializa peralte de vigas de concreto y excluye la acepción vial", () => {
  const contextual = buildContextualSearchQuery(
    "¿Qué es el peralte en una viga de concreto y qué función cumple en su resistencia estructural?"
  );
  assert.match(contextual, /peralte efectivo d/);
  assert.match(contextual, /profundidad efectiva/);
  assert.match(contextual, /concreto reforzado/);
  assert.match(contextual, /manuales universitarios/);
  assert.match(contextual, /reglamentos y normas de diseño estructural/);
  assert.match(contextual, /Excluye el peralte vial/);
  assert.doesNotMatch(contextual, /inclinación transversal de la calzada/);
});
